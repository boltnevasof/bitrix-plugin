/**
 * Leaky-bucket rate limiter для Bitrix24 REST API.
 * Бесплатный тариф: 2 req/s, платный: 5 req/s.
 * Cooldown 500ms между одиночными запросами.
 * Batch считается как 1 запрос.
 */
export class RateLimiter {
  private tokens: number;
  private lastRefill: number;
  private lastRequest: number = 0;

  constructor(
    private readonly maxTokens: number = 2,
    private readonly refillRateMs: number = 1000,
    private readonly cooldownMs: number = 500,
  ) {
    this.tokens = maxTokens;
    this.lastRefill = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    const newTokens = (elapsed / this.refillRateMs) * this.maxTokens;
    this.tokens = Math.min(this.maxTokens, this.tokens + newTokens);
    this.lastRefill = now;
  }

  async acquire(): Promise<void> {
    this.refill();

    // Cooldown между запросами
    const sinceLast = Date.now() - this.lastRequest;
    if (sinceLast < this.cooldownMs) {
      await sleep(this.cooldownMs - sinceLast);
    }

    // Ждём если нет токенов
    while (this.tokens < 1) {
      await sleep(this.cooldownMs);
      this.refill();
    }

    this.tokens -= 1;
    this.lastRequest = Date.now();
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Exponential backoff с jitter для retry при 503/5xx (QUERY_LIMIT_EXCEEDED).
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  baseDelayMs: number = 1000,
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err as Error;
      if (attempt === maxRetries) break;

      const delay = baseDelayMs * Math.pow(2, attempt);
      const jitter = Math.random() * delay * 0.5;
      await sleep(delay + jitter);
    }
  }

  throw lastError;
}
