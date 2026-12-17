import type { Category } from '../lib/types';

export interface SourceSeed {
  kind: string;
  token: string;
  label?: string;
  category: Category;
}

/**
 * OFM Chatter crawl list — Telegram (connected accounts + public channels)
 * and OFM web boards ONLY. No general corporate or non-chatter jobs.
 *
 * Adding a new Telegram group or web board:
 *   npm run sources -- add telegram_public <channel_username> "Label"
 *   npm run sources -- add telegram_account main:@group_username "Label"
 *   npm run sources -- add telegram_account main:-1001234567890 "Private Group"
 *   npm run sources -- add ofm_jsonld https://agency-site.com/careers "Agency"
 *   npm run sources -- add ofm_rss https://feed-url.com/rss "Feed"
 */
export const SOURCE_SEEDS: SourceSeed[] = [
  // ---------------------------------------------------------- Telegram connected accounts
  // Auto-scans all joined OFM/chatter groups & channels across every connected
  // Telegram account (TELEGRAM_SESSION / TELEGRAM_SESSION_1..N / TELEGRAM_ACCOUNTS)
  // plus any explicit chat IDs/@usernames in TELEGRAM_GROUPS.
  // Skips cleanly until you connect your first account via `npm run tg:auth`.
  {
    kind: 'telegram_account',
    token: '*',
    label: 'Telegram Accounts (All OFM Groups)',
    category: 'JOB',
  },

  // ---------------------------------------------------------- Telegram public channels
  // Works immediately with zero Telegram credentials via https://t.me/s/<username>.
  // Add any public OFM chatter channel username here or via `npm run sources -- add`.
  {
    kind: 'telegram_public',
    token: 'onlyfanschatters',
    label: 'Telegram: OnlyFans Chatters Hiring',
    category: 'JOB',
  },
  {
    kind: 'telegram_public',
    token: 'chatterjobs',
    label: 'Telegram: OFM Chatter Jobs',
    category: 'JOB',
  },

  // ---------------------------------------------------------- OFM web ("net") boards
  {
    kind: 'ofmjobs',
    token: 'chatter',
    label: 'OFMJobs (Chatters)',
    category: 'JOB',
  },
  {
    kind: 'ofmjob',
    token: 'chatter',
    label: 'OFMJob.com (Chatters)',
    category: 'JOB',
  },
  {
    kind: 'ofm_jsonld',
    token: 'https://chatterapply.com/',
    label: 'ChatterApply',
    category: 'JOB',
  },
  {
    kind: 'ofm_jsonld',
    token: 'https://lovanetwork.com/',
    label: 'LovaNetwork',
    category: 'JOB',
  },
];
