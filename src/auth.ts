import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { TokenData, OAuthTokenResponse, Logger } from './types.js';

// ── ENV ──

const ENV = {
  ENCRYPTION_KEY: process.env.BITRIX24_ENCRYPTION_KEY ?? '',
  ENCRYPTION_ALGORITHM: process.env.BITRIX24_ENCRYPTION_ALGORITHM ?? '',
  ENC_PREFIX: process.env.BITRIX24_ENC_PREFIX ?? '',
  OAUTH_TOKEN_URL: process.env.BITRIX24_OAUTH_TOKEN_URL ?? 'https://oauth.bitrix.info/oauth/token/',
  LOCK_TIMEOUT_MS: Number(process.env.BITRIX24_LOCK_TIMEOUT_MS ?? '10000'),
  STALE_LOCK_TTL_MS: Number(process.env.BITRIX24_STALE_LOCK_TTL_MS ?? '30000'),
};

// ── Encryption ──

function getEncryptionKey(): Buffer {
  if (!ENV.ENCRYPTION_KEY) throw new Error('BITRIX24_ENCRYPTION_KEY не задан в env');
  return Buffer.from(ENV.ENCRYPTION_KEY, 'hex');
}

function getAlgorithm(): crypto.CipherGCMTypes {
  if (!ENV.ENCRYPTION_ALGORITHM) throw new Error('BITRIX24_ENCRYPTION_ALGORITHM не задан в env');
  return ENV.ENCRYPTION_ALGORITHM as crypto.CipherGCMTypes;
}

function getEncPrefix(): string {
  if (!ENV.ENC_PREFIX) throw new Error('BITRIX24_ENC_PREFIX не задан в env');
  return ENV.ENC_PREFIX;
}

export function encrypt(plaintext: string): string {
  const key = getEncryptionKey();
  const algorithm = getAlgorithm();
  const encPrefix = getEncPrefix();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(algorithm, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${encPrefix}${iv.toString('hex')}:${encrypted.toString('hex')}:${tag.toString('hex')}`;
}

export function decrypt(ciphertext: string): string {
  const encPrefix = getEncPrefix();
  if (!ciphertext.startsWith(encPrefix)) return ciphertext;
  const key = getEncryptionKey();
  const algorithm = getAlgorithm();
  const parts = ciphertext.slice(encPrefix.length).split(':');
  if (parts.length !== 3) throw new Error('Неверный формат зашифрованных данных');
  const iv = Buffer.from(parts[0], 'hex');
  const encrypted = Buffer.from(parts[1], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const decipher = crypto.createDecipheriv(algorithm, key, iv);
  decipher.setAuthTag(tag);
  return decipher.update(encrypted) + decipher.final('utf8');
}

// ── Token Store ──

export class TokenStore {
  private filePath: string;
  private data: TokenData | null = null;
  private lockPath: string;

  constructor(dataDir: string, private readonly logger: Logger) {
    this.filePath = path.join(dataDir, 'token.json');
    this.lockPath = path.join(dataDir, 'token.lock');
  }

  async load(): Promise<TokenData | null> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const stored = JSON.parse(raw) as Record<string, unknown>;

      this.data = {
        authType: stored.authType as 'webhook' | 'oauth',
        domain: stored.domain as string,
        connectedAt: stored.connectedAt as string,
        status: stored.status as 'connected' | 'disconnected',
      };

      if (stored.webhookUrl) {
        this.data.webhookUrl = decrypt(stored.webhookUrl as string);
      }
      if (stored.clientId) {
        this.data.clientId = stored.clientId as string;
      }
      if (stored.clientSecret) {
        this.data.clientSecret = decrypt(stored.clientSecret as string);
      }
      if (stored.accessToken) {
        this.data.accessToken = decrypt(stored.accessToken as string);
      }
      if (stored.refreshToken) {
        this.data.refreshToken = decrypt(stored.refreshToken as string);
      }
      if (stored.tokenExpiresAt) {
        this.data.tokenExpiresAt = stored.tokenExpiresAt as number;
      }

      this.logger.info(`Токены загружены из ${this.filePath}`);
      return this.data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.debug('Файл токенов не найден, будет создан при подключении');
        return null;
      }
      this.logger.error(`Ошибка чтения токенов: ${(err as Error).message}`);
      return null;
    }
  }

  async save(data: TokenData): Promise<void> {
    this.data = data;

    const stored: Record<string, unknown> = {
      authType: data.authType,
      domain: data.domain,
      connectedAt: data.connectedAt,
      status: data.status,
    };

    if (data.webhookUrl) stored.webhookUrl = encrypt(data.webhookUrl);
    if (data.clientId) stored.clientId = data.clientId;
    if (data.clientSecret) stored.clientSecret = encrypt(data.clientSecret);
    if (data.accessToken) stored.accessToken = encrypt(data.accessToken);
    if (data.refreshToken) stored.refreshToken = encrypt(data.refreshToken);
    if (data.tokenExpiresAt) stored.tokenExpiresAt = data.tokenExpiresAt;

    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });

    // Atomic write: tmp → rename
    const tmpPath = `${this.filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(stored, null, 2), 'utf-8');
    await fs.rename(tmpPath, this.filePath);

    this.logger.info('Токены сохранены');
  }

  async updateStatus(status: 'connected' | 'disconnected'): Promise<void> {
    if (!this.data) return;
    this.data.status = status;
    await this.save(this.data);
  }

  async updateTokens(accessToken: string, refreshToken: string, expiresIn: number): Promise<void> {
    if (!this.data) return;
    this.data.accessToken = accessToken;
    this.data.refreshToken = refreshToken;
    this.data.tokenExpiresAt = Date.now() + expiresIn * 1000;
    this.data.status = 'connected';
    await this.save(this.data);
  }

  get(): TokenData | null {
    return this.data;
  }

  // ── File-based mutex для OAuth refresh ──

  async acquireLock(timeoutMs: number = ENV.LOCK_TIMEOUT_MS): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        await fs.mkdir(path.dirname(this.lockPath), { recursive: true });
        await fs.writeFile(this.lockPath, String(process.pid), { flag: 'wx' });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          // Lock exists — check if stale
          try {
            const stat = await fs.stat(this.lockPath);
            if (Date.now() - stat.mtimeMs > ENV.STALE_LOCK_TTL_MS) {
              await fs.unlink(this.lockPath);
              continue;
            }
          } catch {
            // Lock file disappeared
            continue;
          }
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        throw err;
      }
    }
    return false;
  }

  async releaseLock(): Promise<void> {
    try {
      await fs.unlink(this.lockPath);
    } catch {
      // Lock already released
    }
  }
}

// ── OAuth Refresh ──

export async function refreshOAuthToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
  logger: Logger,
): Promise<OAuthTokenResponse> {
  const url = new URL(ENV.OAUTH_TOKEN_URL);
  url.searchParams.set('grant_type', 'refresh_token');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('client_secret', clientSecret);
  url.searchParams.set('refresh_token', refreshToken);

  logger.debug('OAuth refresh: запрашиваем новые токены');

  const res = await fetch(url.toString(), { method: 'POST' });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OAuth refresh failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as OAuthTokenResponse;

  if (!data.access_token || !data.refresh_token) {
    throw new Error('OAuth refresh: пустой ответ');
  }

  logger.info('OAuth refresh: токены обновлены');
  return data;
}
