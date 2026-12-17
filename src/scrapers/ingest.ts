/**
 * The OFM Chatter ingestion engine, callable from both the CLI and the cron route.
 *
 * Crawls ONLY OFM chatter sources across Telegram (connected user accounts +
 * public channels) and OFM web boards. Every source is bounded by time budget,
 * persists in parallel, and retires listings that vanish from their board.
 */
import { prisma } from '../lib/db';
import { pool, positiveInt, type Adapter, type RawListing } from './core';
import {
  telegram_public,
  telegram_account,
  disconnectTelegramClients,
} from './adapters/telegram';
import { ofmjobs, ofmjob, ofm_jsonld, ofm_rss, ofm_reddit } from './adapters/ofm-web';
import { fromList } from '../lib/utils';
import { isCategory } from '../lib/types';
import { SOURCE_SEEDS } from './sources';

const ADAPTERS: Record<string, Adapter> = {
  telegram_public,
  telegram_account,
  ofmjobs,
  ofmjob,
  ofm_jsonld,
  ofm_rss,
  ofm_reddit,
};

export const OFM_ADAPTER_KINDS = Object.keys(ADAPTERS);

export interface IngestOptions {
  /** Max sources to crawl in this run. */
  limit?: number;
  /** Stop starting new sources once this much wall clock has passed. */
  timeBudgetMs?: number;
  /** Restrict to one category or one adapter kind. */
  only?: string;
  kind?: string;
  /** Mark listings not seen in this many days as inactive. 0 disables. */
  staleDays?: number;
  concurrency?: number;
  /** Re-seed the crawl list even when sources already exist. */
  forceSeed?: boolean;
  onLog?: (line: string) => void;
}

export interface IngestResult {
  sourcesTotal: number;
  sourcesEnabled: number;
  sourcesSeeded: number;
  sourcesRun: number;
  sourcesFailed: number;
  listingsUpserted: number;
  retired: number;
  purged: number;
  durationMs: number;
  totals: { active: number; companies: number; byCategory: Record<string, number> };
  perSource: { source: string; count: number; error?: string }[];
}

const companyCache = new Map<string, Promise<string | null>>();

async function upsertCompany(raw: RawListing): Promise<string | null> {
  const slug = raw.companySlug;
  const name = raw.companyName;
  if (!slug || !name) return null;

  const inFlight = companyCache.get(slug);
  if (inFlight) return inFlight;

  const work = upsertCompanyNow(raw, slug, name).catch((err) => {
    companyCache.delete(slug);
    throw err;
  });
  companyCache.set(slug, work);
  return work;
}

async function upsertCompanyNow(
  raw: RawListing,
  slug: string,
  name: string,
): Promise<string | null> {
  const company = await prisma.company.upsert({
    where: { slug },
    create: {
      slug,
      name,
      logoUrl: raw.companyLogo ?? null,
      domain: raw.companyDomain ?? null,
      industry: raw.industry ?? null,
      source: raw.source,
    },
    update: {
      name,
      ...(raw.companyLogo ? { logoUrl: raw.companyLogo } : {}),
      ...(raw.industry ? { industry: raw.industry } : {}),
    },
    select: { id: true },
  });

  return company.id;
}

function resolveCategory(raw: RawListing): string {
  if (raw.category === 'JOB' && raw.employmentType === 'CONTRACT') return 'CONTRACT';
  return raw.category;
}

async function persist(raw: RawListing, sourceId: string | null): Promise<boolean> {
  if (!raw.title?.trim() || !raw.applyUrl?.trim() || !raw.externalId) return false;

  const companyId = await upsertCompany(raw);

  const shared = {
    category: resolveCategory(raw),
    title: raw.title.trim().slice(0, 300),
    description: raw.description ?? '',
    applyUrl: raw.applyUrl.trim(),
    companyId,
    companyName: raw.companyName ?? null,
    locations: fromList(raw.locations),
    remote: raw.remote ?? true,
    workArrangement: raw.workArrangement ?? 'Remote',
    employmentType: raw.employmentType ?? null,
    seniority: raw.seniority ?? null,
    tags: fromList(raw.tags),
    salaryMin: raw.salaryMin ?? null,
    salaryMax: raw.salaryMax ?? null,
    salaryCurrency: raw.salaryCurrency ?? null,
    amountMin: raw.amountMin ?? null,
    amountMax: raw.amountMax ?? null,
    amountCurrency: raw.amountCurrency ?? null,
    deadline: raw.deadline ?? null,
    funder: raw.funder ?? null,
    postedAt: raw.postedAt ?? new Date(),
    fetchedAt: new Date(),
    active: true,
    retiredAt: null,
    sourceId,
  };

  await prisma.listing.upsert({
    where: { source_externalId: { source: raw.source, externalId: raw.externalId } },
    create: { externalId: raw.externalId, source: raw.source, ...shared },
    update: shared,
  });

  return true;
}

/**
 * Load the OFM chatter crawl list and disable any legacy non-OFM sources.
 * Safe to call repeatedly; it upserts.
 */
export async function seedSources(): Promise<number> {
  // Disable legacy corporate ATS / Grants.gov / non-OFM sources so only OFM chatter sources crawl.
  await prisma.source.updateMany({
    where: { kind: { notIn: OFM_ADAPTER_KINDS } },
    data: { enabled: false },
  });

  for (const seed of SOURCE_SEEDS) {
    await prisma.source.upsert({
      where: { kind_token: { kind: seed.kind, token: seed.token } },
      create: {
        kind: seed.kind,
        token: seed.token,
        label: seed.label ?? null,
        category: seed.category,
        enabled: true,
      },
      update: { label: seed.label ?? null, category: seed.category, enabled: true },
    });
  }
  return SOURCE_SEEDS.length;
}

const SOURCE_TIMEOUT_MS = 5 * 60_000;

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} exceeded ${Math.round(ms / 1000)}s and was abandoned`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer)) as Promise<T>;
}

export async function runIngestion(options: IngestOptions = {}): Promise<IngestResult> {
  const started = Date.now();
  const runStart = Date.now();
  const {
    limit,
    timeBudgetMs,
    only,
    kind,
    staleDays = 0,
    forceSeed = false,
    concurrency = positiveInt(process.env.INGEST_CONCURRENCY, 4),
    onLog = () => {},
  } = options;

  const deadline = timeBudgetMs ? started + timeBudgetMs : 0;
  const persistConcurrency = positiveInt(process.env.INGEST_PERSIST, 8);

  let seeded = 0;
  const ofmSourcesBefore = await prisma.source.count({
    where: { kind: { in: OFM_ADAPTER_KINDS }, enabled: true },
  });
  if (ofmSourcesBefore === 0 || forceSeed) {
    seeded = await seedSources();
    onLog(`  seeded ${seeded} OFM chatter sources`);
  }

  const sources = await prisma.source.findMany({
    where: {
      enabled: true,
      kind: kind ? kind : { in: OFM_ADAPTER_KINDS },
      ...(only ? { category: only.toUpperCase() } : {}),
    },
    orderBy: [{ lastRunAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
    ...(limit ? { take: limit } : {}),
  });

  let listingsUpserted = 0;
  let retiredThisRun = 0;
  let sourcesFailed = 0;
  let sourcesRun = 0;
  const perSource: IngestResult['perSource'] = [];

  try {
    await pool(sources, concurrency, async (source) => {
      if (timeBudgetMs && Date.now() - started > timeBudgetMs) return;

      const adapter = ADAPTERS[source.kind];
      const label = `${source.kind}/${source.token}`;

      if (!adapter || !isCategory(source.category)) {
        perSource.push({ source: label, count: 0, error: 'no adapter or bad category' });
        return;
      }

      try {
        const remaining = timeBudgetMs
          ? Math.max(1_000, timeBudgetMs - (Date.now() - started))
          : SOURCE_TIMEOUT_MS;

        const raws = await withTimeout(
          adapter({
            token: source.token,
            label: source.label,
            category: source.category,
          }),
          Math.min(remaining, SOURCE_TIMEOUT_MS),
          label,
        );

        let saved = 0;
        let unreached = 0;

        await pool(raws, persistConcurrency, async (raw) => {
          if (deadline && Date.now() > deadline) {
            unreached++;
            return;
          }
          try {
            if (await persist(raw, source.id)) saved++;
          } catch {
            // One malformed record must not lose the rest of the batch.
          }
        });

        // Retire listings that disappeared from web boards; keep Telegram messages
        // alive until they age out naturally (a quiet chat shouldn't wipe prior posts).
        const isTelegramSource =
          source.kind === 'telegram_public' || source.kind === 'telegram_account';

        if (!isTelegramSource && saved > 0 && unreached === 0) {
          const gone = await prisma.listing.updateMany({
            where: { sourceId: source.id, active: true, fetchedAt: { lt: new Date(runStart) } },
            data: { active: false, retiredAt: new Date() },
          });
          retiredThisRun += gone.count;
          if (gone.count) onLog(`  --  ${label.padEnd(34)} retired ${gone.count}`);
        }

        listingsUpserted += saved;
        sourcesRun++;
        perSource.push({
          source: label,
          count: saved,
          ...(unreached ? { error: `deadline reached, ${unreached} not stored` } : {}),
        });
        onLog(
          `  ok  ${label.padEnd(34)} ${String(saved).padStart(5)}` +
            (unreached ? `  (${unreached} left for next run)` : ''),
        );

        await prisma.source.update({
          where: { id: source.id },
          data: { lastRunAt: new Date(), lastCount: saved, lastError: null },
        });
      } catch (err) {
        sourcesFailed++;
        const message = err instanceof Error ? err.message : String(err);
        perSource.push({ source: label, count: 0, error: message.slice(0, 200) });
        onLog(`  ERR ${label.padEnd(34)} ${message.slice(0, 60)}`);

        await prisma.source.update({
          where: { id: source.id },
          data: { lastRunAt: new Date(), lastError: message.slice(0, 300) },
        });
      }
    });
  } finally {
    await disconnectTelegramClients();
  }

  // Age out old Telegram chatter posts (e.g. older than 30 days) and purge retired rows.
  const tgExpiryDays = positiveInt(process.env.TELEGRAM_LISTING_TTL_DAYS, 30);
  const tgExpired = await prisma.listing.updateMany({
    where: {
      source: 'telegram',
      active: true,
      postedAt: { lt: new Date(Date.now() - tgExpiryDays * 86_400_000) },
    },
    data: { active: false, retiredAt: new Date() },
  });
  retiredThisRun += tgExpired.count;

  let purged = 0;
  if (staleDays > 0) {
    const cutoff = new Date(Date.now() - staleDays * 86_400_000);
    const result = await prisma.listing.deleteMany({
      where: { active: false, retiredAt: { lt: cutoff } },
    });
    purged = result.count;
  }

  const [active, companies, grouped] = await Promise.all([
    prisma.listing.count({ where: { active: true } }),
    prisma.company.count(),
    prisma.listing.groupBy({
      by: ['category'],
      where: { active: true },
      _count: { _all: true },
    }),
  ]);

  const byCategory: Record<string, number> = {};
  for (const row of grouped) byCategory[row.category] = row._count._all;

  const sourcesTotal = await prisma.source.count();
  const sourcesEnabled = await prisma.source.count({ where: { enabled: true } });

  return {
    sourcesTotal,
    sourcesEnabled,
    sourcesSeeded: seeded,
    sourcesRun,
    sourcesFailed,
    listingsUpserted,
    retired: retiredThisRun,
    purged,
    durationMs: Date.now() - started,
    totals: { active, companies, byCategory },
    perSource,
  };
}
