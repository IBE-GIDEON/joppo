/**
 * CLI to manage OFM chatter crawl sources (Telegram channels/groups, connected
 * Telegram accounts, and web boards) directly in the database.
 *
 * Examples:
 *   npm run sources -- list
 *   npm run sources -- add telegram_public ofmchatterjobs "TG: OFM Chatter Jobs"
 *   npm run sources -- add telegram_account main:@privategroup "TG Private Group"
 *   npm run sources -- add telegram_account main:-1001234567890 "TG Agency Group"
 *   npm run sources -- add ofm_jsonld https://someagency.com/careers "Some Agency"
 *   npm run sources -- add ofm_rss https://example.com/jobs.rss "Example RSS"
 *   npm run sources -- disable telegram_public oldchannel
 */
import fs from 'node:fs';
import path from 'node:path';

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

const VALID_KINDS = new Set([
  'telegram_public',
  'telegram_account',
  'ofmjobs',
  'ofmjob',
  'ofm_jsonld',
  'ofm_rss',
  'ofm_reddit',
]);

async function main() {
  loadEnv();
  const { prisma } = await import('../lib/db');
  const [cmd = 'list', kind, token, ...rest] = process.argv.slice(2);
  const label = rest.join(' ').trim() || null;

  if (cmd === 'list') {
    const rows = await prisma.source.findMany({
      orderBy: [{ enabled: 'desc' }, { kind: 'asc' }, { token: 'asc' }],
    });
    console.log(`\n  Sources (${rows.filter((r) => r.enabled).length} enabled / ${rows.length} total):`);
    console.log('  ' + '-'.repeat(82));
    for (const r of rows) {
      const state = r.enabled ? 'ON ' : 'OFF';
      const err = r.lastError ? ` ERR: ${r.lastError.slice(0, 40)}` : '';
      console.log(
        `  [${state}] ${r.kind.padEnd(17)} ${r.token.padEnd(34)} count=${String(r.lastCount).padStart(4)}${err}`,
      );
    }
    console.log('');
    return;
  }

  if (cmd === 'add') {
    if (!kind || !token || !VALID_KINDS.has(kind)) {
      console.error(
        `Usage: npm run sources -- add <${[...VALID_KINDS].join('|')}> <token> [label]`,
      );
      process.exitCode = 1;
      return;
    }
    const row = await prisma.source.upsert({
      where: { kind_token: { kind, token } },
      create: { kind, token, label, category: 'JOB', enabled: true },
      update: { label: label ?? undefined, enabled: true, lastError: null },
    });
    console.log(`  Saved source: ${row.kind}/${row.token} (${row.label ?? 'no label'}) [enabled]`);
    return;
  }

  if (cmd === 'disable' || cmd === 'enable') {
    if (!kind || !token) {
      console.error(`Usage: npm run sources -- ${cmd} <kind> <token>`);
      process.exitCode = 1;
      return;
    }
    const res = await prisma.source.updateMany({
      where: { kind, token },
      data: { enabled: cmd === 'enable', ...(cmd === 'enable' ? { lastError: null } : {}) },
    });
    console.log(`  Updated ${res.count} source(s): ${kind}/${token} -> ${cmd}d`);
    return;
  }

  console.error('Unknown command. Use: list | add | enable | disable');
  process.exitCode = 1;
}

main().catch((err) => {
  console.error('  fatal:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
