import { RateLimiter, withRetry } from './rate-limiter.js';
import { TokenStore, refreshOAuthToken } from './auth.js';
import { buildBatchCommands } from './batch.js';
import type {
  Bitrix24Response,
  Bitrix24BatchResponse,
  Bitrix24Config,
  BatchCommand,
  Logger,
} from './types.js';

const ENV = {
  RATE_LIMIT_RPS: Number(process.env.BITRIX24_RATE_LIMIT_RPS ?? '2'),
  RATE_LIMIT_REFILL_MS: Number(process.env.BITRIX24_RATE_LIMIT_REFILL_MS ?? '1000'),
  RATE_LIMIT_COOLDOWN_MS: Number(process.env.BITRIX24_RATE_LIMIT_COOLDOWN_MS ?? '500'),
  TOKEN_BUFFER_MS: Number(process.env.BITRIX24_TOKEN_BUFFER_MS ?? String(5 * 60 * 1000)),
  RETRY_MAX: Number(process.env.BITRIX24_RETRY_MAX ?? '2'),
  RETRY_BASE_DELAY_MS: Number(process.env.BITRIX24_RETRY_BASE_DELAY_MS ?? '1000'),
};

/**
 * HTTP-клиент для Bitrix24 REST API.
 *
 * Два формата в зависимости от authType:
 * - webhook: POST https://{domain}/rest/{user_id}/{token}/{method}.json
 * - oauth:   POST https://{domain}/rest/{method}.json + Authorization: Bearer {token}
 *
 * Все методы — POST. Формат имён: {module}.{entity}.{action}.
 */
export class ApiClient {
  private readonly limiter = new RateLimiter(
    ENV.RATE_LIMIT_RPS,
    ENV.RATE_LIMIT_REFILL_MS,
    ENV.RATE_LIMIT_COOLDOWN_MS,
  );
  private webhookUrl: string | null = null;
  private domain: string | null = null;
  private accessToken: string | null = null;
  private authType: 'webhook' | 'oauth' = 'webhook';

  constructor(
    private readonly tokenStore: TokenStore,
    private readonly config: Partial<Bitrix24Config>,
    private readonly logger: Logger,
  ) {}

  /**
   * Инициализация клиента из конфига/токенов.
   */
  configure(config: {
    authType: 'webhook' | 'oauth';
    webhookUrl?: string;
    domain?: string;
    accessToken?: string;
  }): void {
    this.authType = config.authType;
    this.webhookUrl = config.webhookUrl ?? null;
    this.domain = config.domain ?? null;
    this.accessToken = config.accessToken ?? null;
  }

  /**
   * Обновить access token (после refresh).
   */
  updateAccessToken(token: string): void {
    this.accessToken = token;
  }

  /**
   * Построить URL для вызова метода.
   */
  private buildUrl(method: string): string {
    if (this.authType === 'webhook' && this.webhookUrl) {
      // webhookUrl = https://mycompany.bitrix24.com/rest/1/abc123xyz/
      const base = this.webhookUrl.endsWith('/')
        ? this.webhookUrl
        : `${this.webhookUrl}/`;
      return `${base}${method}.json`;
    }

    if (this.domain) {
      const domain = this.domain.replace(/\/$/, '');
      const protocol = domain.startsWith('http') ? '' : 'https://';
      return `${protocol}${domain}/rest/${method}.json`;
    }

    throw new Error('Bitrix24: не настроен webhookUrl или domain');
  }

  /**
   * Заголовки для OAuth-режима.
   */
  private get headers(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.authType === 'oauth' && this.accessToken) {
      h['Authorization'] = `Bearer ${this.accessToken}`;
    }
    return h;
  }

  /**
   * Проверить и обновить токен перед запросом (OAuth).
   */
  private async ensureToken(): Promise<void> {
    if (this.authType !== 'oauth') return;

    const tokenData = this.tokenStore.get();
    if (!tokenData) return;

    const expiresAt = tokenData.tokenExpiresAt ?? 0;

    if (Date.now() + ENV.TOKEN_BUFFER_MS < expiresAt) return;

    // Нужен refresh
    this.logger.info('OAuth: токен скоро истечёт, обновляем');
    await this.doRefresh(tokenData);
  }

  /**
   * Выполнить refresh с мьютексом.
   */
  private async doRefresh(tokenData: {
    clientId?: string;
    clientSecret?: string;
    refreshToken?: string;
  }): Promise<void> {
    if (!tokenData.clientId || !tokenData.clientSecret || !tokenData.refreshToken) {
      throw new Error('OAuth refresh: отсутствуют clientId, clientSecret или refreshToken');
    }

    const locked = await this.tokenStore.acquireLock();
    if (!locked) {
      this.logger.warn('OAuth refresh: не удалось получить lock, пропускаем');
      return;
    }

    try {
      const result = await refreshOAuthToken(
        tokenData.clientId,
        tokenData.clientSecret,
        tokenData.refreshToken,
        this.logger,
      );

      this.accessToken = result.access_token;
      await this.tokenStore.updateTokens(
        result.access_token,
        result.refresh_token,
        result.expires_in,
      );
    } finally {
      await this.tokenStore.releaseLock();
    }
  }

  /**
   * Выполнить запрос к Bitrix24 REST API.
   */
  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Bitrix24Response<T>> {
    await this.ensureToken();
    await this.limiter.acquire();

    return withRetry(async () => {
      const url = this.buildUrl(method);
      this.logger.debug(`POST ${url}`);

      const res = await fetch(url, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(params),
      });

      if (res.status === 503) {
        throw new Error('QUERY_LIMIT_EXCEEDED (503)');
      }
      if (res.status >= 500) {
        throw new Error(`Server error (${res.status})`);
      }

      const json = (await res.json()) as Bitrix24Response<T>;

      if (json.error) {
        // 401 — попробовать refresh и retry
        if (
          res.status === 401 ||
          json.error === 'expired_token' ||
          json.error === 'invalid_token'
        ) {
          if (this.authType === 'oauth') {
            const tokenData = this.tokenStore.get();
            if (tokenData) {
              await this.doRefresh(tokenData);
              throw new Error('Token refreshed, retrying');
            }
          }
          throw new Error(`Unauthorized: ${json.error_description ?? json.error}`);
        }

        throw new Error(`Bitrix24 API error: ${json.error} — ${json.error_description ?? ''}`);
      }

      return json;
    }, ENV.RETRY_MAX, ENV.RETRY_BASE_DELAY_MS);
  }

  /**
   * Batch-запрос: до 50 подзапросов за один HTTP-вызов.
   * Считается как 1 запрос к rate limit.
   */
  async batch(
    commands: BatchCommand[],
    halt: 0 | 1 = 0,
  ): Promise<Bitrix24BatchResponse> {
    await this.ensureToken();
    await this.limiter.acquire();

    const cmd = buildBatchCommands(commands);
    const url = this.buildUrl('batch');

    this.logger.debug(`BATCH ${url} (${commands.length} commands)`);

    const res = await fetch(url, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ halt, cmd }),
    });

    if (!res.ok) {
      throw new Error(`Batch request failed (${res.status})`);
    }

    return (await res.json()) as Bitrix24BatchResponse;
  }

  /**
   * Health check: вызов profile для проверки подключения.
   */
  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.call('profile');
      return !!res.result;
    } catch {
      return false;
    }
  }
}
