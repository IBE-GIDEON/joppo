/**
 * Telegram OFM chatter scrapers — supports BOTH:
 *
 * 1. `telegram_public`  — Scrapes any public Telegram channel via https://t.me/s/<username>
 *                         with zero API credentials required.
 * 2. `telegram_account` — Connects to one or multiple real Telegram user accounts
 *                         via official Telegram Client API (MTProto / GramJS) so you
 *                         can scrape PRIVATE & PUBLIC groups, supergroups, and channels
 *                         that your Telegram account(s) have joined.
 *
 * Multi-account configuration (env vars):
 *   TELEGRAM_API_ID      - API ID from https://my.telegram.org
 *   TELEGRAM_API_HASH    - API Hash from https://my.telegram.org
 *   TELEGRAM_SESSION     - StringSession for default account ("main")
 *   TELEGRAM_SESSION_1.. - Optional additional accounts ("acc1", "acc2", ...)
 *   TELEGRAM_ACCOUNTS    - Optional JSON array for full multi-account setup:
 *                          [{"name":"acc1","session":"...","groups":["@group1","-100..."]}]
 *   TELEGRAM_GROUPS      - Optional comma-separated @usernames or -100... chat IDs to scrape
 *   TELEGRAM_SCAN_ALL    - Set "1" to scan every joined group/channel (not just OFM-named ones)
 *   TELEGRAM_LOOKBACK_DAYS - How many days back to read messages (default 14 for accounts, 45 public)
 *   TELEGRAM_MAX_MESSAGES  - Max recent messages per group/channel (default 150)
 */
import { fetchText, positiveInt, safeDate, sleep, type Adapter, type RawListing } from '../core';
import { parseOfmChatterPost } from '../ofm';

// ------------------------------------------------------------------ HTML helpers

function decodeHtml(input: string): string {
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

function normalizeChannelSlug(raw: string): { username: string; strict: boolean } {
  const [head, mode] = raw.split(':');
  const cleaned = (head ?? '')
    .trim()
    .replace(/^https?:\/\/(?:t\.me|telegram\.me)\/(?:s\/)?/i, '')
    .replace(/^@/, '')
    .replace(/[/?#].*$/, '')
    .trim();
  return { username: cleaned, strict: mode?.trim().toLowerCase() === 'strict' };
}

interface ParsedPublicMessage {
  msgId: number;
  postRef: string;
  postedAt: Date | null;
  text: string;
  links: string[];
}

function parsePublicChannelHtml(html: string, username: string): {
  channelTitle: string | null;
  messages: ParsedPublicMessage[];
  minId: number | null;
} {
  const titleRaw = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)?.[1];
  const channelTitle = titleRaw ? decodeHtml(titleRaw).trim() : null;

  const wraps = html.split('tgme_widget_message_wrap').slice(1);
  const messages: ParsedPublicMessage[] = [];
  let minId: number | null = null;

  for (const wrap of wraps) {
    const postRef = wrap.match(/data-post="([^"]+)"/i)?.[1];
    if (!postRef) continue;
    const idNum = Number(postRef.split('/')[1]);
    if (!Number.isFinite(idNum) || idNum <= 0) continue;
    if (minId === null || idNum < minId) minId = idNum;

    const textBlock = wrap.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1];
    if (!textBlock) continue;

    const links = [...textBlock.matchAll(/href="([^"]+)"/gi)]
      .map((m) => decodeHtml(m[1]).trim())
      .filter((u) => /^https?:\/\//i.test(u));

    const plainText = decodeHtml(
      textBlock
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n')
        .replace(/<[^>]+>/g, ''),
    )
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!plainText) continue;

    const dt = wrap.match(/<time[^>]+datetime="([^"]+)"/i)?.[1];
    messages.push({
      msgId: idNum,
      postRef,
      postedAt: safeDate(dt),
      text: plainText,
      links,
    });
  }

  return { channelTitle, messages, minId };
}

/**
 * Scrape a public Telegram channel via its web preview (`https://t.me/s/<username>`).
 * Requires zero Telegram API credentials.
 */
export const telegram_public: Adapter = async ({ token, label, category }) => {
  const { username, strict } = normalizeChannelSlug(token);
  if (!username) return [];

  const lookbackDays = positiveInt(process.env.TELEGRAM_PUBLIC_LOOKBACK_DAYS, 45);
  const cutoffMs = Date.now() - lookbackDays * 86_400_000;
  const maxPages = 3;

  const seenIds = new Set<number>();
  const out: RawListing[] = [];
  let before: number | null = null;
  let channelTitle: string | null = label ?? `@${username}`;

  for (let page = 0; page < maxPages; page++) {
    const url = before
      ? `https://t.me/s/${encodeURIComponent(username)}?before=${before}`
      : `https://t.me/s/${encodeURIComponent(username)}`;

    const html = await fetchText(url);
    const parsed = parsePublicChannelHtml(html, username);
    if (page === 0 && parsed.channelTitle) {
      channelTitle = label || parsed.channelTitle;
    }

    if (parsed.messages.length === 0) break;

    let hitOldCutoff = false;
    for (const msg of parsed.messages) {
      if (seenIds.has(msg.msgId)) continue;
      seenIds.add(msg.msgId);

      if (msg.postedAt && msg.postedAt.getTime() < cutoffMs) {
        hitOldCutoff = true;
        continue;
      }

      const fallbackUrl = `https://t.me/${username}/${msg.msgId}`;
      const listing = parseOfmChatterPost({
        externalId: `tg:${username}:${msg.msgId}`,
        source: 'telegram',
        text: msg.text,
        fallbackUrl,
        extraLinks: msg.links,
        companyName: channelTitle ?? `@${username}`,
        postedAt: msg.postedAt,
        extraTags: ['Telegram', `@${username}`],
        category,
        ignoreHandles: [username],
        filter: {
          assumeOfmContext: !strict,
          requireHiringSignal: true,
        },
      });

      if (listing) out.push(listing);
    }

    if (hitOldCutoff || !parsed.minId || parsed.minId === before) break;
    before = parsed.minId;
    await sleep(400);
  }

  return out;
};

// ------------------------------------------------------------------ MTProto user accounts

export interface TelegramAccountConfig {
  name: string;
  apiId: number;
  apiHash: string;
  session: string;
  groups: string[];
}

/**
 * Load all configured Telegram user accounts from environment variables.
 * Supports single account (TELEGRAM_SESSION), numbered accounts (TELEGRAM_SESSION_1..N),
 * or full JSON multi-account config (TELEGRAM_ACCOUNTS).
 */
export function loadTelegramAccounts(): TelegramAccountConfig[] {
  const defaultApiId = Number.parseInt((process.env.TELEGRAM_API_ID ?? '').trim(), 10);
  const defaultApiHash = (process.env.TELEGRAM_API_HASH ?? '').trim();
  const globalGroups = (process.env.TELEGRAM_GROUPS ?? '')
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);

  const accounts: TelegramAccountConfig[] = [];
  const seenNames = new Set<string>();

  const pushAccount = (cfg: {
    name?: string;
    apiId?: number | string;
    apiHash?: string;
    session?: string;
    groups?: string[];
  }) => {
    const session = (cfg.session ?? '').trim();
    const apiId = Number.parseInt(String(cfg.apiId ?? defaultApiId), 10);
    const apiHash = (cfg.apiHash ?? defaultApiHash).trim();
    const name = (cfg.name ?? `acc${accounts.length + 1}`).trim().toLowerCase();

    if (!session || !Number.isFinite(apiId) || apiId <= 0 || !apiHash) return;
    if (seenNames.has(name)) return;
    seenNames.add(name);

    accounts.push({
      name,
      apiId,
      apiHash,
      session,
      groups: [...new Set([...(cfg.groups ?? []), ...globalGroups])],
    });
  };

  // 1. JSON array: TELEGRAM_ACCOUNTS='[{"name":"acc1","session":"...","groups":["@ofmjobs"]}]'
  const rawJson = (process.env.TELEGRAM_ACCOUNTS ?? '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object') {
            pushAccount(item as Record<string, any>);
          }
        }
      }
    } catch (err) {
      console.warn(
        '[telegram] Invalid TELEGRAM_ACCOUNTS JSON:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  // 2. Default single account: TELEGRAM_SESSION
  if (process.env.TELEGRAM_SESSION?.trim()) {
    pushAccount({ name: 'main', session: process.env.TELEGRAM_SESSION });
  }

  // 3. Numbered accounts: TELEGRAM_SESSION_1 .. TELEGRAM_SESSION_20
  for (let i = 1; i <= 20; i++) {
    const sess = process.env[`TELEGRAM_SESSION_${i}`]?.trim();
    if (sess) {
      const groupsRaw = process.env[`TELEGRAM_GROUPS_${i}`] ?? '';
      const groups = groupsRaw
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean);
      pushAccount({ name: `acc${i}`, session: sess, groups });
    }
  }

  return accounts;
}

const OFM_DIALOG_NAME_RE =
  /\b(ofm|onlyfans|chatter|chatting|fanvue|fansly|agency|hiring|jobs?|remote|work|recruit|va\b|staff)\b/i;

// Cache connected GramJS clients per account within a crawl run.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const activeClients = new Map<string, Promise<any>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getClient(account: TelegramAccountConfig): Promise<any> {
  const existing = activeClients.get(account.name);
  if (existing) return existing;

  const connecting = (async () => {
    const { TelegramClient } = await import('teleproto');
    const { StringSession } = await import('teleproto/sessions');
    const { Logger } = await import('teleproto/extensions');

    const client = new TelegramClient(
      new StringSession(account.session),
      account.apiId,
      account.apiHash,
      {
        connectionRetries: 3,
        baseLogger: new Logger('none' as never),
      },
    );

    await client.connect();
    const authorized = await client.checkAuthorization();
    if (!authorized) {
      await client.disconnect().catch(() => {});
      throw new Error(
        `Telegram session for account "${account.name}" is expired or unauthorized. Run "npm run tg:auth" to reconnect.`,
      );
    }
    return client;
  })().catch((err) => {
    activeClients.delete(account.name);
    throw err;
  });

  activeClients.set(account.name, connecting);
  return connecting;
}

/** Cleanly close all open MTProto connections when a crawl finishes. */
export async function disconnectTelegramClients(): Promise<void> {
  const pending = [...activeClients.values()];
  activeClients.clear();
  await Promise.all(
    pending.map(async (p) => {
      try {
        const client = await p;
        await client.disconnect();
      } catch {
        // Ignore disconnect errors on shutdown.
      }
    }),
  );
}

function parseAccountToken(token: string): { accountName: string | null; chatRef: string } {
  const trimmed = token.trim();
  if (trimmed === '*' || trimmed === '') return { accountName: null, chatRef: '*' };
  const colon = trimmed.indexOf(':');
  if (colon > 0 && !trimmed.startsWith('http')) {
    return {
      accountName: trimmed.slice(0, colon).trim().toLowerCase(),
      chatRef: trimmed.slice(colon + 1).trim() || '*',
    };
  }
  return { accountName: null, chatRef: trimmed };
}

function extractMessageLinks(message: any): string[] {
  const links: string[] = [];
  const text: string = message?.message ?? '';
  const entities: any[] = Array.isArray(message?.entities) ? message.entities : [];

  for (const ent of entities) {
    if (ent?.url && /^https?:\/\//i.test(ent.url)) {
      links.push(ent.url);
    } else if (
      ent?.className === 'MessageEntityUrl' &&
      typeof ent.offset === 'number' &&
      typeof ent.length === 'number'
    ) {
      const slice = text.slice(ent.offset, ent.offset + ent.length).trim();
      if (slice) links.push(/^https?:\/\//i.test(slice) ? slice : `https://${slice}`);
    } else if (
      ent?.className === 'MessageEntityMention' &&
      typeof ent.offset === 'number' &&
      typeof ent.length === 'number'
    ) {
      const handle = text.slice(ent.offset, ent.offset + ent.length).replace(/^@/, '').trim();
      if (handle) links.push(`https://t.me/${handle}`);
    }
  }
  return links;
}

function buildTelegramPermalink(entity: any, msgId: number): string {
  const username = entity?.username ? String(entity.username).trim() : '';
  if (username) return `https://t.me/${username}/${msgId}`;
  const rawId = String(entity?.id ?? '').replace(/^-100/, '').replace(/^-/, '');
  return rawId ? `https://t.me/c/${rawId}/${msgId}` : `https://t.me/`;
}

async function scrapeChatWithClient(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  entity: any;
  accountName: string;
  label?: string | null;
  category: 'JOB' | 'GRANT' | 'PARTNERSHIP' | 'INVESTMENT' | 'CONTRACT';
  maxMessages: number;
  cutoffSec: number;
}): Promise<RawListing[]> {
  const { client, entity, accountName, label, category, maxMessages, cutoffSec } = args;
  const chatTitle =
    label ||
    entity?.title ||
    (entity?.username ? `@${entity.username}` : `Telegram Group ${String(entity?.id ?? '')}`);
  const chatUsername = entity?.username ? String(entity.username).trim() : '';
  const chatKey = chatUsername || String(entity?.id ?? 'chat').replace(/^-/, '');
  const assumeOfmContext = OFM_DIALOG_NAME_RE.test(`${chatTitle} ${chatUsername}`);

  let messages: any[] = [];
  try {
    messages = await client.getMessages(entity, { limit: maxMessages });
  } catch (err: any) {
    // Respect Telegram FloodWait gracefully instead of hammering.
    const waitSec = Number(err?.seconds ?? 0);
    if (waitSec > 0 && waitSec <= 15) {
      await sleep((waitSec + 1) * 1000);
      messages = await client.getMessages(entity, { limit: maxMessages });
    } else {
      throw err;
    }
  }

  const out: RawListing[] = [];
  for (const msg of messages) {
    const text = typeof msg?.message === 'string' ? msg.message.trim() : '';
    if (!text) continue;

    const msgDateSec = Number(msg?.date ?? 0);
    if (msgDateSec > 0 && msgDateSec < cutoffSec) continue;

    const msgId = Number(msg?.id ?? 0);
    if (!msgId) continue;

    const extraLinks = extractMessageLinks(msg);
    const fallbackUrl = buildTelegramPermalink(entity, msgId);

    const listing = parseOfmChatterPost({
      externalId: `tg:${chatKey}:${msgId}`,
      source: 'telegram',
      text,
      fallbackUrl,
      extraLinks,
      companyName: chatTitle,
      postedAt: msgDateSec > 0 ? new Date(msgDateSec * 1000) : new Date(),
      extraTags: ['Telegram', chatUsername ? `@${chatUsername}` : chatTitle.slice(0, 32), `tg:${accountName}`],
      category,
      ignoreHandles: chatUsername ? [chatUsername] : [],
      filter: {
        assumeOfmContext,
        requireHiringSignal: true,
      },
    });

    if (listing) out.push(listing);
  }

  return out;
}

/**
 * Scrape OFM chatter jobs from joined Telegram groups/channels via one or more
 * connected Telegram user accounts (MTProto).
 *
 * When no Telegram account credentials are configured yet, returns [] cleanly
 * so web & public channel scraping continue uninterrupted until accounts are ready.
 */
export const telegram_account: Adapter = async ({ token, label, category }) => {
  const accounts = loadTelegramAccounts();
  if (accounts.length === 0) {
    console.log(
      '  [telegram_account] No Telegram accounts connected yet. Run "npm run tg:auth" and set TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION (or TELEGRAM_ACCOUNTS).',
    );
    return [];
  }

  const { accountName, chatRef } = parseAccountToken(token);
  const targets = accountName
    ? accounts.filter((a) => a.name === accountName)
    : chatRef === '*'
      ? accounts
      : [accounts[0]];

  if (targets.length === 0) {
    throw new Error(
      `Telegram account "${accountName}" is not configured in TELEGRAM_SESSION / TELEGRAM_ACCOUNTS.`,
    );
  }

  const lookbackDays = positiveInt(process.env.TELEGRAM_LOOKBACK_DAYS, 14);
  const maxMessages = positiveInt(process.env.TELEGRAM_MAX_MESSAGES, 150);
  const scanAll = process.env.TELEGRAM_SCAN_ALL === '1';
  const cutoffSec = Math.floor((Date.now() - lookbackDays * 86_400_000) / 1000);

  const out: RawListing[] = [];
  const seenExternalIds = new Set<string>();

  for (const account of targets) {
    const client = await getClient(account);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entitiesToScrape: any[] = [];
    const seenEntityIds = new Set<string>();

    const addEntity = (ent: any) => {
      if (!ent) return;
      const eid = String(ent.id ?? ent.username ?? '');
      if (!eid || seenEntityIds.has(eid)) return;
      seenEntityIds.add(eid);
      entitiesToScrape.push(ent);
    };

    if (chatRef !== '*') {
      const numeric = /^-?\d+$/.test(chatRef) ? Number(chatRef) : chatRef.replace(/^https?:\/\/t\.me\//i, '');
      const ent = await client.getEntity(numeric);
      addEntity(ent);
    } else {
      // 1. Explicitly configured groups/channels for this account
      for (const grp of account.groups) {
        try {
          const numeric = /^-?\d+$/.test(grp) ? Number(grp) : grp.replace(/^https?:\/\/t\.me\//i, '');
          const ent = await client.getEntity(numeric);
          addEntity(ent);
        } catch (err) {
          console.warn(
            `  [telegram:${account.name}] Could not resolve group "${grp}":`,
            err instanceof Error ? err.message : err,
          );
        }
      }

      // 2. Auto-discover joined groups/channels whose title/username matches OFM/chatter/jobs
      const dialogs = await client.getDialogs({ limit: 200 });
      for (const dialog of dialogs) {
        if (!dialog.isGroup && !dialog.isChannel) continue;
        const ent = dialog.entity as any;
        const nameAndUser = `${dialog.title ?? ''} ${ent?.username ?? ''}`;
        if (scanAll || OFM_DIALOG_NAME_RE.test(nameAndUser)) {
          addEntity(ent);
        }
      }
    }

    for (const ent of entitiesToScrape) {
      try {
        const items = await scrapeChatWithClient({
          client,
          entity: ent,
          accountName: account.name,
          label: chatRef !== '*' ? label : null,
          category,
          maxMessages,
          cutoffSec,
        });
        for (const item of items) {
          if (seenExternalIds.has(item.externalId)) continue;
          seenExternalIds.add(item.externalId);
          out.push(item);
        }
      } catch (err) {
        console.warn(
          `  [telegram:${account.name}] Failed reading ${ent?.title ?? ent?.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
      await sleep(300);
    }
  }

  return out;
};
