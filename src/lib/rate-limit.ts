import { prisma } from '@/lib/db';

/**
 * Rate limiting and monthly search usage tracking.
 *
 * Counting happens in the database rather than in process memory. Serverless
 * instances each hold their own memory and are created and destroyed
 * constantly, so an in-memory counter would let an attacker reset the limit
 * simply by being routed to a fresh instance.
 *
 * An hourly burst cap protects the catalogue from automated scraping while
 * staying generous for normal searching. Signed-in searches also increment a
 * monthly counter for admin visibility.
 */

/** Hourly burst caps. Generous for a person, tight for a script. */
export const BURST_LIMITS = {
  anonymous: 60,
  signedIn: 600,
} as const;

export interface RateResult {
  ok: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window resets, for the Retry-After header. */
  retryAfter: number;
  reason?: 'burst';
}

function hourWindow(now = new Date()): string {
  return now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

function monthWindow(now = new Date()): string {
  return now.toISOString().slice(0, 7); // YYYY-MM
}

function secondsToNextHour(now = new Date()): number {
  return 3600 - (now.getMinutes() * 60 + now.getSeconds());
}

function secondsToNextMonth(now = new Date()): number {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return Math.max(60, Math.round((next.getTime() - now.getTime()) / 1000));
}

/**
 * Increment a counter and report whether it is over its limit.
 *
 * The upsert is atomic, so two simultaneous requests cannot both read the same
 * count and both decide they are under the limit.
 */
async function bump(
  key: string,
  window: string,
  limit: number,
  ttlSeconds: number,
): Promise<{ count: number; ok: boolean }> {
  try {
    const row = await prisma.usage.upsert({
      where: { key_window: { key, window } },
      create: {
        key,
        window,
        count: 1,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      },
      update: { count: { increment: 1 } },
      select: { count: true },
    });
    return { count: row.count, ok: row.count <= limit };
  } catch {
    // A limiter that cannot reach the database must not take the site down.
    return { count: 0, ok: true };
  }
}

/** The caller's IP, from the headers the platform sets in front of us. */
export function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return (
    req.headers.get('x-real-ip') ??
    req.headers.get('cf-connecting-ip') ??
    'unknown'
  );
}

export interface LimitContext {
  userId: string | null;
}

/** Check hourly burst limits for a search request. */
export async function checkSearchLimit(
  req: Request,
  ctx: LimitContext,
): Promise<RateResult> {
  const now = new Date();

  const burstLimit = ctx.userId ? BURST_LIMITS.signedIn : BURST_LIMITS.anonymous;
  const burstKey = ctx.userId ? `u:${ctx.userId}` : `ip:${clientIp(req)}`;
  const burst = await bump(burstKey, hourWindow(now), burstLimit, 3600);

  if (!burst.ok) {
    return {
      ok: false,
      limit: burstLimit,
      remaining: 0,
      retryAfter: secondsToNextHour(now),
      reason: 'burst',
    };
  }

  // Record monthly search volume for signed-in users (tracking only, no cap).
  if (ctx.userId) {
    await bump(`q:${ctx.userId}`, monthWindow(now), Number.MAX_SAFE_INTEGER, secondsToNextMonth(now));
  }

  return {
    ok: true,
    limit: burstLimit,
    remaining: Math.max(0, burstLimit - burst.count),
    retryAfter: 0,
  };
}

/** Headers that tell a well-behaved client where it stands. */
export function rateHeaders(result: RateResult): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
  };
  if (!result.ok) headers['Retry-After'] = String(result.retryAfter);
  return headers;
}

/** Drop expired counters. Called from the crawl, which already runs hourly. */
export async function purgeExpiredUsage(): Promise<number> {
  try {
    const { count } = await prisma.usage.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
    return count;
  } catch {
    return 0;
  }
}
