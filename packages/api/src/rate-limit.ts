/**
 * Token-bucket rate limiting, in memory.
 *
 * In memory because the supported deployments run one web process; a bucket
 * per token in a Map costs nothing and needs no table. If PrintBench ever runs
 * several web replicas, this moves to Postgres behind the same interface.
 */

export interface RateDecision {
  allowed: boolean
  limit: number
  remaining: number
  /** Seconds until the bucket is full again (allowed) or has a token (refused). */
  resetSeconds: number
}

interface Bucket {
  tokens: number
  updatedAt: number
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>()

  /**
   * Checks and spends one request for `key`, allowing `perMinute` on average
   * with bursts of up to a tenth of that (at least 10).
   */
  take(key: string, perMinute: number, now = Date.now()): RateDecision {
    const capacity = Math.max(10, Math.ceil(perMinute / 10))
    const refillPerMs = perMinute / 60_000

    const bucket = this.buckets.get(key) ?? { tokens: capacity, updatedAt: now }
    bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.updatedAt) * refillPerMs)
    bucket.updatedAt = now

    const allowed = bucket.tokens >= 1
    if (allowed) bucket.tokens -= 1
    this.buckets.set(key, bucket)
    this.sweep(now)

    const missing = allowed ? capacity - bucket.tokens : 1 - bucket.tokens
    return {
      allowed,
      limit: perMinute,
      remaining: Math.floor(bucket.tokens),
      resetSeconds: Math.max(1, Math.ceil(missing / refillPerMs / 1000)),
    }
  }

  private lastSweep = 0

  /** Forgets buckets idle for ten minutes, so the map cannot grow without bound. */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return
    this.lastSweep = now
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > 600_000) this.buckets.delete(key)
    }
  }
}
