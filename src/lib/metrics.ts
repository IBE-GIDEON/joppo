import { prisma } from '@/lib/db';

/**
 * Everything the admin dashboard shows, gathered in one pass.
 *
 * All of the counting happens in Postgres and comes back as a handful of small
 * rows. Nothing here writes, and nothing here is derived from anything the
 * user controls, so it is safe to run on every page load.
 */

/** Supabase's free tier ceiling. Used to project when storage runs out. */
const SUPABASE_FREE_BYTES = 500 * 1024 * 1024;

export interface Point {
  day: string;
  value: number;
}

export interface PersonRow {
  id: string;
  email: string | null;
  name: string | null;
  joined: Date;
  onboarded: boolean;
  savedListings: number;
  savedSearches: number;
  searches: number;
}

export interface Metrics {
  generatedAt: Date;

  people: {
    total: number;
    today: number;
    last7: number;
    last30: number;
    onboarded: number;
    onboardRate: number;
    signupSeries: Point[];
  };

  usage: {
    searchesThisMonth: number;
    activeSearchers: number;
    busiest: PersonRow[];
  };

  catalogue: {
    active: number;
    retired: number;
    companies: number;
    byCategory: { category: string; count: number }[];
    retiredLast24h: number;
  };

  crawl: {
    sources: number;
    enabled: number;
    failing: number;
    neverRun: number;
    ranLast24h: number;
    oldestRunAt: Date | null;
    newestRunAt: Date | null;
    hoursSinceOldest: number | null;
    failures: { label: string; kind: string; error: string; lastRunAt: Date | null }[];
  };

  limits: {
    dbBytes: number;
    dbLimitBytes: number;
    dbPercent: number;
    /** Days until the database reaches the free-tier ceiling, if it is growing. */
    dbDaysLeft: number | null;
    /** Measured bytes per day. Zero until there are two snapshots to compare. */
    dbBytesPerDay: number;
    snapshots: number;
    dbLatencyMs: number;
  };

  people_list: PersonRow[];
}

/** Postgres returns bigint for count(); every count below is cast to int. */
type Row = Record<string, unknown>;

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const date = (v: unknown): Date | null => (v ? new Date(v as string) : null);

export async function collectMetrics(): Promise<Metrics> {
  const startedAt = Date.now();

  const [
    peopleRow,
    signupRows,
    catalogueRow,
    categoryRows,
    sourceRow,
    failureRows,
    sizeRow,
    usageRows,
    rosterRows,
    snapshotRows,
    busiestRows,
  ] = await Promise.all([
    prisma.$queryRawUnsafe<Row[]>(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE "createdAt" >= CURRENT_DATE)::int AS today,
             COUNT(*) FILTER (WHERE "createdAt" >= now() - INTERVAL '7 days')::int AS last7,
             COUNT(*) FILTER (WHERE "createdAt" >= now() - INTERVAL '30 days')::int AS last30
      FROM "User"`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT to_char(d, 'YYYY-MM-DD') AS day, COUNT(u.id)::int AS value
      FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') d
      LEFT JOIN "User" u ON u."createdAt" >= d AND u."createdAt" < d + INTERVAL '1 day'
      GROUP BY d ORDER BY d`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT COUNT(*) FILTER (WHERE active)::int AS active,
             COUNT(*) FILTER (WHERE NOT active)::int AS retired,
             COUNT(*) FILTER (WHERE "retiredAt" >= now() - INTERVAL '24 hours')::int AS retired24,
             (SELECT COUNT(*)::int FROM "Company") AS companies
      FROM "Listing"`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT category, COUNT(*)::int AS count
      FROM "Listing" WHERE active GROUP BY category ORDER BY count DESC`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE enabled)::int AS enabled,
             COUNT(*) FILTER (WHERE "lastError" IS NOT NULL)::int AS failing,
             COUNT(*) FILTER (WHERE "lastRunAt" IS NULL AND enabled)::int AS never_run,
             COUNT(*) FILTER (WHERE "lastRunAt" >= now() - INTERVAL '24 hours')::int AS ran24,
             MIN("lastRunAt") FILTER (WHERE enabled) AS oldest,
             MAX("lastRunAt") AS newest
      FROM "Source"`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT COALESCE(label, token) AS label, kind, "lastError" AS error, "lastRunAt"
      FROM "Source" WHERE "lastError" IS NOT NULL AND enabled
      ORDER BY "lastRunAt" DESC NULLS LAST LIMIT 12`),

    prisma.$queryRawUnsafe<Row[]>(`SELECT pg_database_size(current_database())::float8 AS bytes`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT REPLACE("key", 'q:', '') AS user_id, "count"::int AS count
      FROM "Usage"
      WHERE "key" LIKE 'q:%' AND "window" = to_char(now(), 'YYYY-MM')`),

    prisma.$queryRawUnsafe<Row[]>(`
      WITH page AS (
        SELECT id, email, name, "createdAt"
        FROM "User" ORDER BY "createdAt" DESC LIMIT 300
      )
      SELECT u.id, u.email, u.name, u."createdAt" AS joined,
             pr."completedAt" AS onboarded,
             (SELECT COUNT(*)::int FROM "SavedListing" sl WHERE sl."userId" = u.id) AS saved_listings,
             (SELECT COUNT(*)::int FROM "SavedSearch" ss WHERE ss."userId" = u.id) AS saved_searches
      FROM page u
      LEFT JOIN "Profile" pr ON pr."userId" = u.id
      ORDER BY u."createdAt" DESC`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT "takenAt", "dbBytes"::float8 AS bytes, listings::int AS listings
      FROM "Snapshot" WHERE "takenAt" >= now() - INTERVAL '30 days'
      ORDER BY "takenAt" ASC`),

    prisma.$queryRawUnsafe<Row[]>(`
      SELECT u.id, u.email, u.name, u."createdAt" AS joined,
             pr."completedAt" AS onboarded,
             usg."count"::int AS searches
      FROM "Usage" usg
      JOIN "User" u ON u.id = REPLACE(usg."key", 'q:', '')
      LEFT JOIN "Profile" pr ON pr."userId" = u.id
      WHERE usg."key" LIKE 'q:%' AND usg."window" = to_char(now(), 'YYYY-MM')
      ORDER BY usg."count" DESC LIMIT 10`),
  ]);

  const dbLatencyMs = Date.now() - startedAt;

  const searchesByUser = new Map<string, number>();
  for (const row of usageRows) {
    searchesByUser.set(String(row.user_id), num(row.count));
  }

  const toPerson = (r: Row): PersonRow => {
    const id = String(r.id);
    return {
      id,
      email: (r.email as string | null) ?? null,
      name: (r.name as string | null) ?? null,
      joined: new Date(r.joined as string),
      onboarded: Boolean(r.onboarded),
      savedListings: num(r.saved_listings),
      savedSearches: num(r.saved_searches),
      searches: r.searches !== undefined ? num(r.searches) : searchesByUser.get(id) ?? 0,
    };
  };

  const roster = rosterRows.map(toPerson);

  const p = peopleRow[0] ?? {};
  const c = catalogueRow[0] ?? {};
  const s = sourceRow[0] ?? {};

  const total = num(p.total);
  const onboarded = roster.filter((r) => r.onboarded).length;

  const oldestRunAt = date(s.oldest);
  const hoursSinceOldest = oldestRunAt
    ? Math.floor((Date.now() - oldestRunAt.getTime()) / 3_600_000)
    : null;

  const dbBytes = num(sizeRow[0]?.bytes);
  const activeListings = num(c.active);

  const first = snapshotRows[0];
  const last = snapshotRows[snapshotRows.length - 1];
  let bytesPerDay = 0;
  if (first && last && first !== last) {
    const spanDays =
      (new Date(last.takenAt as string).getTime() - new Date(first.takenAt as string).getTime()) /
      86_400_000;
    if (spanDays >= 0.5) bytesPerDay = (num(last.bytes) - num(first.bytes)) / spanDays;
  }
  const dbDaysLeft =
    bytesPerDay > 0
      ? Math.max(0, Math.round((SUPABASE_FREE_BYTES - dbBytes) / bytesPerDay))
      : null;

  return {
    generatedAt: new Date(),

    people: {
      total,
      today: num(p.today),
      last7: num(p.last7),
      last30: num(p.last30),
      onboarded,
      onboardRate: total > 0 ? onboarded / total : 0,
      signupSeries: signupRows.map((r) => ({ day: String(r.day), value: num(r.value) })),
    },

    usage: {
      searchesThisMonth: [...searchesByUser.values()].reduce((a, b) => a + b, 0),
      activeSearchers: searchesByUser.size,
      busiest: busiestRows.map(toPerson),
    },

    catalogue: {
      active: activeListings,
      retired: num(c.retired),
      companies: num(c.companies),
      byCategory: categoryRows.map((r) => ({
        category: String(r.category),
        count: num(r.count),
      })),
      retiredLast24h: num(c.retired24),
    },

    crawl: {
      sources: num(s.total),
      enabled: num(s.enabled),
      failing: num(s.failing),
      neverRun: num(s.never_run),
      ranLast24h: num(s.ran24),
      oldestRunAt,
      newestRunAt: date(s.newest),
      hoursSinceOldest,
      failures: failureRows.map((r) => ({
        label: String(r.label),
        kind: String(r.kind),
        error: String(r.error ?? '').slice(0, 200),
        lastRunAt: date(r.lastRunAt),
      })),
    },

    limits: {
      dbBytes,
      dbLimitBytes: SUPABASE_FREE_BYTES,
      dbPercent: dbBytes / SUPABASE_FREE_BYTES,
      dbDaysLeft,
      dbBytesPerDay: bytesPerDay,
      snapshots: snapshotRows.length,
      dbLatencyMs,
    },

    people_list: roster,
  };
}
