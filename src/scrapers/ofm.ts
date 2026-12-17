import {
  cleanDescription,
  companySlugFor,
  dedupeTags,
  inferEmploymentType,
  inferSeniority,
  type RawListing,
} from './core';
import type { Category } from '../lib/types';

/**
 * Shared OFM Chatter classifier and structured field extractor.
 *
 * Every listing scraped from Telegram (public channels or connected user
 * accounts) and from the web passes through here so Joppo indexes ONLY real
 * OnlyFans Management (OFM) chatter hiring posts and rejects non-OFM roles,
 * general chatter noise, and job-seeker "[For Hire]" ads.
 */

const CHATTER_ROLE_RE =
  /\b(chat(?:ter|ting|teur|teuse|ters)s?|chat\s*(?:operator|specialist|agent|manager|sales|rep|support)|sexter|dm\s*chat(?:ter|ting)?)\b/i;

const OFM_CONTEXT_RE =
  /\b(onlyfans|ofm|of\s*agency|of\s*model|of\s*creator|of\s*chat(?:ter|ting)?|fanvue|fansly|infloww|creatorhero|supercreator|chatterly|ppv|adult\s*chat|creator\s*management|18\+|nsfw\s*chat|fans?\s*engagement|upsell(?:ing)?\s*ppv)\b/i;

const NON_CHATTER_ONLY_RE =
  /\b(video\s*editor|graphic\s*designer|media\s*buyer|tiktok\s*va|instagram\s*va|reddit\s*va|model\s*recruiter|account\s*executive|software\s*engineer|developer|copywriter)\b/i;

const HIRING_SIGNAL_RE =
  /\b(hiring|we(?:'re|\s+are)\s+(?:hiring|looking|seeking|recruiting)|looking\s+for|needed|wanted|open\s+(?:role|position|spots?|slots?)|apply|dm\s+(?:me|us)|pm\s+(?:me|us)|send\s+(?:a\s+)?(?:dm|message)|recruiting|recrutement|werving|buscamos|se\s+busca|join\s+our\s+(?:team|agency)|commission|hourly|\/\s*hr|per\s+hour|per\s+month|weekly\s+pay|payouts?|shift|training\s+provided)\b/i;

const JOB_SEEKER_RE =
  /(\[?\bfor\s+hire\b\]?|\bhire\s+me\b|\bi(?:'m|\s+am)\s+(?:looking|searching)\s+for\s+(?:a\s+)?(?:job|work|chatter\s+(?:job|role|position)|agency)|\bseeking\s+(?:a\s+)?(?:chatter\s+)?(?:job|role|position|agency)|\bexperienced\s+chatter\s+looking\s+for\b|\bavailable\s+for\s+(?:immediate\s+)?(?:shifts?|work|hire)\b|\bneed\s+a\s+chatter\s+job\b|\blooking\s+for\s+(?:an?\s+)?ofm\s+agency\s+to\s+work\b)/i;

const STRONG_AGENCY_HIRING_RE =
  /\b(we(?:'re|\s+are)\s+(?:hiring|looking\s+for|recruiting|seeking)|our\s+(?:agency|team)\s+is\s+(?:hiring|looking)|hiring\s+(?:onlyfans|ofm|of|remote|full[- ]?time|part[- ]?time|experienced|beginner)?\s*chat(?:ter|teur)s?|open\s+(?:chatter\s+)?(?:roles?|positions?|slots?)|fill\s+(?:out\s+)?(?:the|this)\s+form|apply\s+(?:here|now|via|below|at))\b/i;

export interface OfmFilterOptions {
  /** True when the source itself is dedicated exclusively to OFM (e.g. ofmjobs.com, @onlyfanschatters). */
  assumeOfmContext?: boolean;
  /** True for chatty Telegram groups where regular conversation happens alongside job posts. */
  requireHiringSignal?: boolean;
}

/**
 * Decide whether a raw post/listing is a legitimate OFM chatter hiring post.
 */
export function isOfmChatterJob(text: string, opts: OfmFilterOptions = {}): boolean {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length < 20) return false;

  // 1. Reject job-seeker "[For Hire]" posts unless clearly overridden by agency hiring phrasing.
  if (JOB_SEEKER_RE.test(clean) && !STRONG_AGENCY_HIRING_RE.test(clean)) {
    return false;
  }

  // 2. Must explicitly mention a chatter / chat operator role.
  const hasChatterRole = CHATTER_ROLE_RE.test(clean);
  if (!hasChatterRole) return false;

  // 3. Must carry OFM context unless the source itself is dedicated to OFM.
  if (!opts.assumeOfmContext && !OFM_CONTEXT_RE.test(clean)) {
    return false;
  }

  // 4. Reject posts that look purely like another role if title-level text doesn't actually hire chatters.
  if (NON_CHATTER_ONLY_RE.test(clean.slice(0, 140)) && !CHATTER_ROLE_RE.test(clean.slice(0, 200))) {
    return false;
  }

  // 5. In noisy chat groups, require an explicit hiring/compensation/apply signal.
  if (opts.requireHiringSignal && !HIRING_SIGNAL_RE.test(clean)) {
    return false;
  }

  return true;
}

export function normalizeCurrency(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed === '$' || /^us\$?$/i.test(trimmed) || /^usd$/i.test(trimmed)) return 'USD';
  if (trimmed === '€' || /^eur$/i.test(trimmed)) return 'EUR';
  if (trimmed === '£' || /^gbp$/i.test(trimmed)) return 'GBP';
  if (/^[A-Z]{3}$/i.test(trimmed)) return trimmed.toUpperCase();
  return null;
}

export interface ExtractedPay {
  salaryMin: number | null;
  salaryMax: number | null;
  salaryCurrency: string | null;
  payTags: string[];
}

/**
 * Extract OFM chatter pay details: hourly base, monthly range, and commission %.
 */
export function extractOfmPay(text: string): ExtractedPay {
  const payTags: string[] = [];
  let salaryMin: number | null = null;
  let salaryMax: number | null = null;
  let salaryCurrency: string | null = null;

  // Hourly rate: "$3-$5/hr", "$3.50/hour", "3-5$/hr"
  const hourly = text.match(
    /(?:([$€£])\s*(\d{1,2}(?:\.\d{1,2})?)\s*(?:[-–—to]+\s*[$€£]?\s*(\d{1,2}(?:\.\d{1,2})?))?\s*(?:\/\s*h(?:r|our)?|\bper\s+h(?:r|our)\b|\bhourly\b))|(?:(\d{1,2}(?:\.\d{1,2})?)\s*(?:[-–—to]+\s*(\d{1,2}(?:\.\d{1,2})?))?\s*([$€£])\s*(?:\/\s*h(?:r|our)?|\bper\s+h(?:r|our)\b))/i,
  );
  if (hourly) {
    const sym = hourly[1] || hourly[6] || '$';
    const lo = hourly[2] || hourly[4];
    const hi = hourly[3] || hourly[5];
    if (lo) {
      payTags.push(hi ? `${sym}${lo}–${sym}${hi}/hr` : `${sym}${lo}/hr`);
    }
  }

  // Commission: "5%-10% commission", "10% net sales", "3-8% comm"
  const comm = text.match(
    /(\d{1,2}(?:\.\d)?)\s*%?\s*(?:[-–—to]+\s*(\d{1,2}(?:\.\d)?)\s*)?%\s*(?:\+\s*\d{1,2}%\s*)?(?:base\s*)?(?:bonus\s*)?(?:comm(?:ission)?|net\s*sales|sales|rev(?:enue)?\s*share|on\s+sales)/i,
  );
  if (comm) {
    payTags.push(comm[2] ? `${comm[1]}–${comm[2]}% comm` : `${comm[1]}% comm`);
  }

  // Monthly range: "$800-$1,500 / month", "$1000-$3000/mo", "$1.5k-$3k/month"
  const monthly = text.match(
    /([$€£])\s?(\d{1,2}(?:[.,]\d{3})+|\d{3,5}|\d(?:\.\d)?k)\s*(?:[-–—]|to)\s*([$€£])?\s?(\d{1,2}(?:[.,]\d{3})+|\d{3,5}|\d(?:\.\d)?k)\s*(?:\/\s*mo(?:nth)?|\bper\s+mo(?:nth)?\b|\bmonthly\b)?/i,
  );
  if (monthly) {
    const cur = normalizeCurrency(monthly[1]) ?? 'USD';
    const parseVal = (s: string) => {
      if (/k$/i.test(s)) return Math.round(parseFloat(s) * 1000);
      return parseInt(s.replace(/[.,]/g, ''), 10);
    };
    const min = parseVal(monthly[2]);
    const max = parseVal(monthly[4]);
    if (Number.isFinite(min) && Number.isFinite(max) && min >= 100 && max >= min && max <= 50_000) {
      salaryMin = min;
      salaryMax = max;
      salaryCurrency = cur;
    }
  }

  return { salaryMin, salaryMax, salaryCurrency, payTags };
}

const APPLY_FORM_RE =
  /https?:\/\/[^\s<>"')\]}]*(?:forms\.gle|docs\.google\.com\/forms|tally\.so|typeform\.com|airtable\.com|jotform\.com|notion\.site|calendly\.com|apply|recruit|career|chatter)[^\s<>"')\]}]*/i;

const ANY_URL_RE = /https?:\/\/[^\s<>"')\]}]+/gi;
const TG_URL_RE = /https?:\/\/(?:t\.me|telegram\.me)\/([a-zA-Z0-9_]{4,32})(?:\/)?(?:\?[^\s<>"')]*)?/gi;
const TG_HANDLE_RE = /(?:^|[\s(,:;])@([a-zA-Z][a-zA-Z0-9_]{3,31})\b/g;
const EMAIL_RE = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/;

function cleanUrl(raw: string): string {
  return raw.replace(/[.,;:!?)\]]+$/, '');
}

/**
 * Pick the best direct application URL from post text and hyperlinks:
 * 1. Direct application form (Google Forms, Tally, Typeform, Airtable, etc.)
 * 2. Recruiter Telegram link (`t.me/<handle>`) or `@handle` (excluding the source channel itself)
 * 3. External URL or `mailto:`
 * 4. Original post URL fallback
 */
export function extractApplyUrl(
  text: string,
  extraLinks: string[] = [],
  fallbackUrl: string,
  ignoreHandles: string[] = [],
): string {
  const ignore = new Set(ignoreHandles.map((h) => h.replace(/^@/, '').toLowerCase()).filter(Boolean));
  const allLinks = [
    ...extraLinks.map(cleanUrl),
    ...(text.match(ANY_URL_RE) ?? []).map(cleanUrl),
  ];

  // 1. Direct application form link
  for (const link of allLinks) {
    if (APPLY_FORM_RE.test(link)) return link;
  }

  // 2. Explicit t.me recruiter link (different from the source channel itself)
  for (const link of allLinks) {
    const m = link.match(/^https?:\/\/(?:t\.me|telegram\.me)\/([a-zA-Z0-9_]{4,32})(?:\/|\?|$)/i);
    if (m && !ignore.has(m[1].toLowerCase()) && !/^s$/i.test(m[1])) {
      return link;
    }
  }
  let tm: RegExpExecArray | null;
  TG_URL_RE.lastIndex = 0;
  while ((tm = TG_URL_RE.exec(text)) !== null) {
    if (!ignore.has(tm[1].toLowerCase()) && !/^s$/i.test(tm[1])) {
      return `https://t.me/${tm[1]}`;
    }
  }

  // 3. @recruiter_handle mention
  TG_HANDLE_RE.lastIndex = 0;
  let hm: RegExpExecArray | null;
  while ((hm = TG_HANDLE_RE.exec(text)) !== null) {
    const handle = hm[1];
    if (!ignore.has(handle.toLowerCase())) {
      return `https://t.me/${handle}`;
    }
  }

  // 4. Non-image external website link
  for (const link of allLinks) {
    if (!/\.(png|jpe?g|gif|webp|mp4|mov)(\?|$)/i.test(link) && !/t\.me\/s\//i.test(link)) {
      return link;
    }
  }

  // 5. Email address
  const email = text.match(EMAIL_RE)?.[1];
  if (email) return `mailto:${email}`;

  return fallbackUrl;
}

const REGION_PATTERNS: [RegExp, string][] = [
  [/\b(worldwide|global|international|anywhere|all countries)\b/i, 'Worldwide'],
  [/\b(philippines|filipino|ph\s+based|pinoy)\b/i, 'Philippines'],
  [/\b(latam|latin\s*america|south\s*america|colombia|venezuela|mexico|argentina|brazil)\b/i, 'LATAM'],
  [/\b(africa|african)\b/i, 'Africa'],
  [/\b(nigeria|nigerian)\b/i, 'Nigeria'],
  [/\b(kenya|kenyan)\b/i, 'Kenya'],
  [/\b(south\s*africa)\b/i, 'South Africa'],
  [/\b(eastern\s*europe|balkans|serbia|romania|ukraine|poland|bulgaria)\b/i, 'Eastern Europe'],
  [/\b(europe|eu\s*based)\b/i, 'Europe'],
  [/\b(united\s*states|usa|us\s*based|north\s*america)\b/i, 'United States'],
  [/\b(united\s*kingdom|uk\s*based)\b/i, 'United Kingdom'],
  [/\b(canada|canadian)\b/i, 'Canada'],
  [/\b(australia|australian)\b/i, 'Australia'],
];

export function extractOfmLocations(text: string): string[] {
  const found: string[] = [];
  for (const [re, label] of REGION_PATTERNS) {
    if (re.test(text)) found.push(label);
  }
  return found.length > 0 ? dedupeTags(found, 5) : ['Worldwide'];
}

const FEATURE_TAGS: [RegExp, string][] = [
  [/\bonlyfans\b|\bofm\b/i, 'OnlyFans'],
  [/\bfanvue\b/i, 'Fanvue'],
  [/\bfansly\b/i, 'Fansly'],
  [/\binfloww\b/i, 'Infloww'],
  [/\bsupercreator\b/i, 'Supercreator'],
  [/\bcreatorhero\b/i, 'CreatorHero'],
  [/\bchatterly\b/i, 'Chatterly'],
  [/\bdiscord\b/i, 'Discord'],
  [/\btelegram\b/i, 'Telegram'],
  [/\bno\s+(?:prior\s+)?experience|beginner|training\s+provided|with\s+or\s+without\s+experience\b/i, 'No experience OK'],
  [/\bexperienced\s+only|proven\s+track|must\s+have\s+experience\b/i, 'Experienced'],
  [/\bweekly\s+pay(?:out)?s?\b/i, 'Weekly pay'],
  [/\bcrypto|usdt|usdc|bitcoin\b/i, 'Crypto payout'],
  [/\bwise|payoneer|bank\s+transfer\b/i, 'Wise / Bank'],
  [/\bnight\s*shift|graveyard\b/i, 'Night shift'],
  [/\b8[\s-]*h(?:ou)?rs?\s*shift|8\s*hours?\b/i, '8h shift'],
  [/\bfrancophone|french\b/i, 'French'],
  [/\bspanish|español|hispanohablante\b/i, 'Spanish'],
  [/\bgerman|deutsch\b/i, 'German'],
  [/\bnederlandstalig|vlaams|dutch\b/i, 'Dutch'],
  [/\bua\s*speaking|ukrainian\b/i, 'Ukrainian'],
];

export function extractOfmTags(text: string, extra: (string | null | undefined)[] = []): string[] {
  const tags: (string | null | undefined)[] = ['OFM Chatter', ...extra];
  for (const [re, label] of FEATURE_TAGS) {
    if (re.test(text)) tags.push(label);
  }
  return dedupeTags(tags, 14);
}

/** Derive a clean, readable title from a free-form Telegram or forum job post. */
export function deriveOfmTitle(text: string, fallback = 'OFM Chatter (Remote)'): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s\-*•➡️🔥🚨💰✨📢📣⚡️✅👉]+/, '').replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 6);

  const first = lines[0] ?? '';
  if (first && first.length <= 120) return first;
  if (first) return `${first.slice(0, 117).trim()}…`;
  return fallback;
}

export interface OfmPostInput {
  externalId: string;
  source: string;
  title?: string | null;
  text: string;
  fallbackUrl: string;
  extraLinks?: string[];
  companyName?: string | null;
  postedAt?: Date | null;
  extraTags?: (string | null | undefined)[];
  locations?: string[];
  employmentType?: string | null;
  salaryMin?: number | null;
  salaryMax?: number | null;
  salaryCurrency?: string | null;
  category?: Category;
  ignoreHandles?: string[];
  filter?: OfmFilterOptions;
}

/**
 * Parse and validate any Telegram or web post into a clean OFM Chatter RawListing.
 * Returns null if the post does not pass the OFM chatter filter.
 */
export function parseOfmChatterPost(input: OfmPostInput): RawListing | null {
  const fullText = [input.title, input.text].filter(Boolean).join('\n').trim();
  if (!isOfmChatterJob(fullText, input.filter)) return null;

  const title = (input.title?.trim() || deriveOfmTitle(input.text)).slice(0, 180);
  const description = cleanDescription(input.text, 6000);
  const pay = extractOfmPay(fullText);
  const applyUrl = extractApplyUrl(
    fullText,
    input.extraLinks ?? [],
    input.fallbackUrl,
    input.ignoreHandles ?? [],
  );

  const companyName = input.companyName?.trim() || 'OFM Agency';
  const locations =
    input.locations && input.locations.length > 0 ? input.locations : extractOfmLocations(fullText);

  const employmentType =
    input.employmentType ??
    inferEmploymentType(title, description) ??
    (/\bcommission[- ]?only\b/i.test(fullText) ? 'CONTRACT' : 'FULL_TIME');

  const tags = extractOfmTags(fullText, [...(input.extraTags ?? []), ...pay.payTags]);

  return {
    externalId: input.externalId.slice(0, 180),
    source: input.source,
    category: input.category ?? (employmentType === 'CONTRACT' ? 'CONTRACT' : 'JOB'),
    title,
    description,
    applyUrl,
    companyName,
    companySlug: companySlugFor(companyName, input.source),
    industry: 'OFM / Creator Management',
    locations,
    remote: true,
    workArrangement: 'Remote',
    employmentType,
    seniority: inferSeniority(title),
    tags,
    salaryMin: input.salaryMin ?? pay.salaryMin,
    salaryMax: input.salaryMax ?? pay.salaryMax,
    salaryCurrency: normalizeCurrency(input.salaryCurrency) ?? pay.salaryCurrency,
    postedAt: input.postedAt ?? new Date(),
  };
}
