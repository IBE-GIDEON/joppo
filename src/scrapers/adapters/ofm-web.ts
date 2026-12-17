/**
 * Web ("net") scrapers dedicated exclusively to OFM / OnlyFans chatter jobs.
 *
 * Adapters:
 *   ofmjobs     https://ofmjobs.com/jobs/chatter (embedded schema.org JobPosting JSON-LD)
 *   ofmjob      https://ofmjob.com/job/chatter (paginated HTML cards)
 *   ofm_jsonld  Any OFM agency career page publishing schema.org JobPosting JSON-LD
 *               (e.g. chatterapply.com, lovanetwork.com, custom agency URLs)
 *   ofm_rss     Any RSS 2.0 / Atom feed filtered strictly for OFM chatter hiring posts
 *   ofm_reddit  Reddit subreddit/search scraper (supports REDDIT_CLIENT_ID/SECRET OAuth)
 */
import {
  cleanDescription,
  inferEmploymentType,
  safeDate,
  sleep,
  type Adapter,
  type RawListing,
} from '../core';
import { jsonld } from './open';
import { normalizeCurrency, parseOfmChatterPost } from '../ofm';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchHtml(url: string, attempt = 0): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      cache: 'no-store',
    });
    if (!res.ok) {
      if (res.status >= 500 && attempt < 1) {
        await sleep(900);
        return fetchHtml(url, attempt + 1);
      }
      throw new Error(`${res.status} ${res.statusText} for ${url}`);
    }
    return await res.text();
  } catch (err) {
    if (attempt < 1) {
      await sleep(900);
      return fetchHtml(url, attempt + 1);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function decodeEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<svg[\s\S]*?<\/svg>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

// ------------------------------------------------------------------ ofmjobs.com

interface LdSalary {
  currency?: string;
  value?: {
    unitText?: string;
    minValue?: number;
    maxValue?: number;
    value?: number;
  };
}

interface LdJob {
  '@type'?: string | string[];
  title?: string;
  description?: string;
  employmentType?: string | string[];
  hiringOrganization?: { name?: string };
  url?: string;
  datePosted?: string;
  baseSalary?: LdSalary;
}

function extractJsonLdJobs(html: string): LdJob[] {
  const out: LdJob[] = [];
  const re = /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
          ? parsed['@graph']
          : [parsed];
      for (const item of items) {
        const type = item?.['@type'];
        const types = Array.isArray(type) ? type : [type];
        if (types.includes('JobPosting')) out.push(item as LdJob);
      }
    } catch {
      // Skip malformed JSON-LD block
    }
  }
  return out;
}

/**
 * Scrapes https://ofmjobs.com/jobs/chatter — embeds 60+ live schema.org JobPosting
 * entries directly in the page HTML with salary, shift, tool, and date metadata.
 */
export const ofmjobs: Adapter = async ({ token, category }) => {
  const url = /^https?:\/\//i.test(token) ? token : `https://ofmjobs.com/jobs/${token}`;
  const html = await fetchHtml(url);
  const nodes = extractJsonLdJobs(html);

  const out: RawListing[] = [];
  const seen = new Set<string>();

  for (const node of nodes) {
    if (!node.title || !node.url) continue;
    const slug = node.url.split('/').filter(Boolean).pop() ?? node.url;
    const externalId = `ofmjobs:${slug}`;
    if (seen.has(externalId)) continue;
    seen.add(externalId);

    const rawEmp = Array.isArray(node.employmentType)
      ? node.employmentType.join(' ')
      : node.employmentType;

    const salVal = node.baseSalary?.value;
    const unit = (salVal?.unitText ?? '').toUpperCase();
    const cur = normalizeCurrency(node.baseSalary?.currency) ?? 'USD';
    const minVal = typeof salVal?.minValue === 'number' ? salVal.minValue : null;
    const maxVal = typeof salVal?.maxValue === 'number' ? salVal.maxValue : (typeof salVal?.value === 'number' ? salVal.value : null);

    const extraTags: string[] = ['Web', 'OFMJobs'];
    let salaryMin: number | null = null;
    let salaryMax: number | null = null;
    let salaryCurrency: string | null = null;

    if (unit === 'HOUR' && (minVal || maxVal)) {
      const sym = cur === 'EUR' ? '€' : cur === 'GBP' ? '£' : '$';
      extraTags.push(minVal && maxVal ? `${sym}${minVal}–${sym}${maxVal}/hr` : `${sym}${minVal ?? maxVal}/hr`);
    } else if ((minVal && minVal >= 100) || (maxVal && maxVal >= 100)) {
      salaryMin = minVal;
      salaryMax = maxVal;
      salaryCurrency = cur;
    }

    const orgName =
      node.hiringOrganization?.name && !/^confidential$/i.test(node.hiringOrganization.name)
        ? node.hiringOrganization.name
        : 'OFM Agency (OFMJobs)';

    const listing = parseOfmChatterPost({
      externalId,
      source: 'ofmjobs',
      title: node.title,
      text: node.description ?? node.title,
      fallbackUrl: node.url,
      companyName: orgName,
      postedAt: safeDate(node.datePosted),
      employmentType: inferEmploymentType(rawEmp, node.title),
      salaryMin,
      salaryMax,
      salaryCurrency,
      extraTags,
      category,
      filter: { assumeOfmContext: true, requireHiringSignal: false },
    });

    if (listing) out.push(listing);
  }

  return out;
};

// ------------------------------------------------------------------ ofmjob.com

/**
 * Scrapes paginated chatter listings from https://ofmjob.com/job/chatter (?page=1..5).
 */
export const ofmjob: Adapter = async ({ token, category }) => {
  const basePath = /^https?:\/\//i.test(token)
    ? token.replace(/\?.*$/, '')
    : `https://ofmjob.com/job/${token.replace(/^\/+/, '')}`;
  const maxPages = 5;

  const out: RawListing[] = [];
  const seen = new Set<string>();

  for (let page = 1; page <= maxPages; page++) {
    const pageUrl = page === 1 ? basePath : `${basePath}?page=${page}`;
    let html: string;
    try {
      html = await fetchHtml(pageUrl);
    } catch (err) {
      if (page === 1) throw err;
      break;
    }

    // Find every job heading anchor on the page and slice the card region up to the next one.
    const anchorRe =
      /<h3[^>]*>\s*<a\s+href="(https:\/\/ofmjob\.com\/job\/chatter\/([^"#?]+))"[^>]*>([\s\S]*?)<\/a>/gi;
    const hits: { index: number; url: string; slug: string; title: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = anchorRe.exec(html)) !== null) {
      hits.push({
        index: m.index,
        url: m[1].trim(),
        slug: m[2].trim(),
        title: stripTags(m[3]),
      });
    }

    if (hits.length === 0) break;

    let addedOnPage = 0;
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i];
      const externalId = `ofmjob:${hit.slug}`;
      if (seen.has(externalId)) continue;
      seen.add(externalId);

      const endIdx = i + 1 < hits.length ? hits[i + 1].index : Math.min(html.length, hit.index + 4500);
      const cardHtml = html.slice(hit.index, endIdx);

      const postedAt = safeDate(cardHtml.match(/<time[^>]+datetime="([^"]+)"/i)?.[1]);
      const jobType = stripTags(
        cardHtml.match(/<span class="sr-only">Job(?:&#0?39;|')s type\s*<\/span>([\s\S]*?)<\/div>/i)?.[1] ?? '',
      );
      const experience = stripTags(
        cardHtml.match(/<span class="sr-only">Experience\s*<\/span>([\s\S]*?)<\/div>/i)?.[1] ?? '',
      );
      const salaryText = stripTags(
        cardHtml.match(/<span class="sr-only">Salary\s*<\/span>([\s\S]*?)<\/div>/i)?.[1] ?? '',
      );

      const tagMatches = [
        ...cardHtml.matchAll(/<a\s+href="https:\/\/ofmjob\.com\/tag\/[^"]+"[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>/gi),
      ].map((tm) => stripTags(tm[1]));

      // Poster/agency name typically appears in an adjacent heading inside the card footer.
      const posterMatch = cardHtml.match(/<h[234][^>]*class="[^"]*(?:font-semibold|font-medium|text-sm)[^"]*"[^>]*>([\s\S]*?)<\/h[234]>/i);
      const posterName = posterMatch ? stripTags(posterMatch[1]) : '';
      const companyName =
        posterName && posterName.length <= 60 && posterName !== hit.title
          ? posterName
          : 'OFM Agency (OFMJob)';

      const summaryParts = [
        hit.title,
        jobType ? `Type: ${jobType}` : '',
        experience ? `Experience: ${experience}` : '',
        salaryText ? `Salary: ${salaryText}` : '',
        tagMatches.length ? `Tags: ${tagMatches.join(', ')}` : '',
      ].filter(Boolean);

      const listing = parseOfmChatterPost({
        externalId,
        source: 'ofmjob',
        title: hit.title,
        text: summaryParts.join('\n'),
        fallbackUrl: hit.url,
        companyName,
        postedAt,
        employmentType: inferEmploymentType(jobType, hit.title),
        extraTags: ['Web', 'OFMJob', ...tagMatches.slice(0, 5)],
        category,
        filter: { assumeOfmContext: true, requireHiringSignal: false },
      });

      if (listing) {
        out.push(listing);
        addedOnPage++;
      }
    }

    if (addedOnPage === 0) break;
    await sleep(450);
  }

  return out;
};

// ------------------------------------------------------------------ ofm_jsonld

/**
 * Scrapes any agency career page with schema.org JobPosting JSON-LD (such as
 * chatterapply.com or lovanetwork.com) and enforces the OFM chatter filter.
 */
export const ofm_jsonld: Adapter = async ({ token, label, category }) => {
  const rawList = await jsonld({ token, label, category });
  const out: RawListing[] = [];

  for (const item of rawList) {
    const parsed = parseOfmChatterPost({
      externalId: `ofmld:${item.externalId}`,
      source: 'ofm_jsonld',
      title: item.title,
      text: item.description || item.title,
      fallbackUrl: item.applyUrl,
      companyName: item.companyName || label || 'OFM Agency',
      postedAt: item.postedAt,
      locations: item.locations,
      employmentType: item.employmentType,
      salaryMin: item.salaryMin,
      salaryMax: item.salaryMax,
      salaryCurrency: item.salaryCurrency,
      extraTags: ['Web', ...(item.tags ?? [])],
      category,
      filter: { assumeOfmContext: true, requireHiringSignal: false },
    });
    if (parsed) out.push(parsed);
  }

  return out;
};

// ------------------------------------------------------------------ ofm_rss

function extractXmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const raw = block.match(re)?.[1] ?? '';
  const uncdata = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1');
  return decodeEntities(uncdata).trim();
}

/**
 * Generic RSS 2.0 / Atom feed adapter filtered strictly for OFM chatter hiring posts.
 * Point token at any RSS/Atom URL (job board feed, forum feed, alert feed).
 */
export const ofm_rss: Adapter = async ({ token, label, category }) => {
  const xml = await fetchHtml(token);
  const isAtom = /<feed[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blocks = isAtom
    ? xml.split(/<entry[\s>]/i).slice(1).map((b) => b.split(/<\/entry>/i)[0] ?? '')
    : xml.split(/<item[\s>]/i).slice(1).map((b) => b.split(/<\/item>/i)[0] ?? '');

  const out: RawListing[] = [];
  for (const block of blocks) {
    const title = stripTags(extractXmlTag(block, 'title'));
    const link = isAtom
      ? decodeEntities(block.match(/<link[^>]+href="([^"]+)"/i)?.[1] ?? '')
      : extractXmlTag(block, 'link');
    const guid = extractXmlTag(block, isAtom ? 'id' : 'guid') || link || title;
    const rawBody =
      extractXmlTag(block, 'content:encoded') ||
      extractXmlTag(block, 'content') ||
      extractXmlTag(block, 'description') ||
      extractXmlTag(block, 'summary');
    const body = cleanDescription(rawBody, 6000);
    const postedAt = safeDate(
      extractXmlTag(block, 'pubDate') ||
        extractXmlTag(block, 'published') ||
        extractXmlTag(block, 'updated'),
    );
    const author =
      stripTags(extractXmlTag(block, 'dc:creator') || extractXmlTag(block, 'author')) ||
      label ||
      'OFM Agency';

    if (!title || !link) continue;

    const listing = parseOfmChatterPost({
      externalId: `rss:${guid.slice(0, 150)}`,
      source: 'ofm_rss',
      title,
      text: body || title,
      fallbackUrl: link,
      companyName: author,
      postedAt,
      extraTags: ['Web', 'RSS'],
      category,
      filter: { assumeOfmContext: false, requireHiringSignal: true },
    });
    if (listing) out.push(listing);
  }

  return out;
};

// ------------------------------------------------------------------ ofm_reddit

async function getRedditOAuthToken(): Promise<string | null> {
  const id = process.env.REDDIT_CLIENT_ID?.trim();
  const secret = process.env.REDDIT_CLIENT_SECRET?.trim();
  if (!id || !secret) return null;

  const auth = Buffer.from(`${id}:${secret}`).toString('base64');
  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'node:joppo-ofm-crawler:v1.0',
    },
    body: 'grant_type=client_credentials',
    cache: 'no-store',
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { access_token?: string };
  return json.access_token ?? null;
}

/**
 * Scrape Reddit OFM chatter subreddits (e.g. token = "OFChatter" or "chatterjobs"
 * or "OnlyFansManagement"). Uses official Reddit OAuth when REDDIT_CLIENT_ID and
 * REDDIT_CLIENT_SECRET are set; skips gracefully if unauthenticated Reddit blocks requests.
 */
export const ofm_reddit: Adapter = async ({ token, category }) => {
  const sub = token.replace(/^r\//i, '').trim();
  if (!sub) return [];

  const oauth = await getRedditOAuthToken().catch(() => null);
  const url = oauth
    ? `https://oauth.reddit.com/r/${encodeURIComponent(sub)}/new?limit=50`
    : `https://www.reddit.com/r/${encodeURIComponent(sub)}/new.json?limit=50`;

  const res = await fetch(url, {
    headers: {
      'User-Agent': 'node:joppo-ofm-crawler:v1.0 (OFM job index)',
      Accept: 'application/json',
      ...(oauth ? { Authorization: `Bearer ${oauth}` } : {}),
    },
    cache: 'no-store',
  });

  if (res.status === 403 || res.status === 429) {
    console.log(
      `  [ofm_reddit] r/${sub} returned ${res.status} (set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET for authenticated Reddit API access).`,
    );
    return [];
  }
  if (!res.ok) {
    throw new Error(`Reddit r/${sub} returned ${res.status}`);
  }

  const body = (await res.json()) as {
    data?: { children?: { data?: Record<string, any> }[] };
  };
  const posts = body.data?.children ?? [];
  const assumeOfm = /ofm|onlyfans|chatter/i.test(sub);
  const out: RawListing[] = [];

  for (const child of posts) {
    const p = child.data;
    if (!p?.id || !p?.title) continue;
    const permalink = `https://www.reddit.com${p.permalink ?? ''}`;
    const text = [p.title, p.selftext ?? ''].filter(Boolean).join('\n\n');

    const listing = parseOfmChatterPost({
      externalId: `reddit:${p.id}`,
      source: 'reddit',
      title: String(p.title),
      text,
      fallbackUrl: permalink,
      extraLinks: p.url && !String(p.url).includes('reddit.com') ? [String(p.url)] : [],
      companyName: p.author ? `u/${p.author} (r/${sub})` : `r/${sub}`,
      postedAt: typeof p.created_utc === 'number' ? new Date(p.created_utc * 1000) : new Date(),
      extraTags: ['Web', 'Reddit', `r/${sub}`],
      category,
      filter: { assumeOfmContext: assumeOfm, requireHiringSignal: true },
    });

    if (listing) out.push(listing);
  }

  return out;
};
