/**
 * Interactive Telegram account connector for Joppo OFM chatter scraping.
 *
 * Usage:
 *   npm run tg:auth          Sign in to a Telegram account, print TELEGRAM_SESSION,
 *                            and list every joined group/channel with its ID.
 *   npm run tg:list          List all joined groups/channels across already-connected
 *                            Telegram accounts (TELEGRAM_SESSION / TELEGRAM_ACCOUNTS).
 *
 * Prerequisites:
 *   Get your official API ID and API Hash from https://my.telegram.org/apps
 *   and set TELEGRAM_API_ID and TELEGRAM_API_HASH in .env (or enter them when prompted).
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { loadTelegramAccounts } from './adapters/telegram';

function loadEnv() {
  const file = path.join(process.cwd(), '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const value = m[2].replace(/^["'](.*)["']$/, '$1');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

async function listDialogsForClient(client: any, accountLabel: string) {
  const dialogs = await client.getDialogs({ limit: 200 });
  const groups = dialogs.filter((d: any) => d.isGroup || d.isChannel);
  console.log(`\n  Joined groups & channels for [${accountLabel}] (${groups.length}):`);
  console.log('  ' + '-'.repeat(72));
  for (const d of groups) {
    const ent = d.entity as any;
    const kind = d.isChannel ? (ent?.megagroup ? 'supergroup' : 'channel') : 'group';
    const user = ent?.username ? `@${ent.username}` : '(private)';
    const id = String(d.id ?? ent?.id ?? '');
    console.log(`  ${kind.padEnd(11)} ${id.padEnd(16)} ${user.padEnd(24)} ${d.title ?? ''}`);
  }
  console.log('');
}

async function runList() {
  const accounts = loadTelegramAccounts();
  if (accounts.length === 0) {
    console.log('\n  No Telegram accounts configured yet.');
    console.log('  Run `npm run tg:auth` first to connect an account.\n');
    return;
  }

  const { TelegramClient } = await import('teleproto');
  const { StringSession } = await import('teleproto/sessions');
  const { Logger } = await import('teleproto/extensions');

  for (const acc of accounts) {
    const client = new TelegramClient(
      new StringSession(acc.session),
      acc.apiId,
      acc.apiHash,
      { connectionRetries: 3, baseLogger: new Logger('none' as never) },
    );
    await client.connect();
    await listDialogsForClient(client, acc.name);
    await client.disconnect();
  }
}

async function runAuth() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n  Joppo — Connect a Telegram Account');
    console.log('  Get TELEGRAM_API_ID and TELEGRAM_API_HASH from https://my.telegram.org/apps\n');

    const apiIdStr =
      process.env.TELEGRAM_API_ID?.trim() || (await rl.question('  TELEGRAM_API_ID: ')).trim();
    const apiHash =
      process.env.TELEGRAM_API_HASH?.trim() || (await rl.question('  TELEGRAM_API_HASH: ')).trim();

    const apiId = Number.parseInt(apiIdStr, 10);
    if (!Number.isFinite(apiId) || apiId <= 0 || !apiHash) {
      throw new Error('Valid TELEGRAM_API_ID and TELEGRAM_API_HASH are required.');
    }

    const { TelegramClient } = await import('teleproto');
    const { StringSession } = await import('teleproto/sessions');
    const { Logger } = await import('teleproto/extensions');

    const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
      connectionRetries: 5,
      baseLogger: new Logger('none' as never),
    });

    await client.start({
      phoneNumber: async () => (await rl.question('  Phone number (with country code, e.g. +234...): ')).trim(),
      password: async () => (await rl.question('  2FA password (leave blank if none): ')).trim(),
      phoneCode: async () => (await rl.question('  Login code sent by Telegram: ')).trim(),
      onError: (err: Error) => console.error('  Telegram auth error:', err.message),
    });

    const sessionString = String(client.session.save());
    const me = (await client.getMe()) as any;
    console.log(`\n  Connected as: ${me?.firstName ?? ''} ${me?.lastName ?? ''} (@${me?.username ?? me?.id})`);
    console.log('\n  Add these to .env AND GitHub Actions Secrets (for automated hourly crawling):');
    console.log('  ' + '-'.repeat(72));
    console.log(`  TELEGRAM_API_ID="${apiId}"`);
    console.log(`  TELEGRAM_API_HASH="${apiHash}"`);
    console.log(`  TELEGRAM_SESSION="${sessionString}"`);
    console.log('  ' + '-'.repeat(72));
    console.log('  (For multiple accounts, use TELEGRAM_SESSION_1, TELEGRAM_SESSION_2, ... or TELEGRAM_ACCOUNTS JSON.)');

    await listDialogsForClient(client, me?.username ?? 'connected');
    await client.disconnect();
  } finally {
    rl.close();
  }
}

async function main() {
  loadEnv();
  const mode = process.argv[2];
  if (mode === '--list' || mode === 'list') {
    await runList();
  } else {
    await runAuth();
  }
}

main().catch((err) => {
  console.error('\n  fatal:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
