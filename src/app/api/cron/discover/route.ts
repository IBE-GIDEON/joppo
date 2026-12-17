import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Legacy corporate ATS discovery is retired. Joppo now crawls OFM chatter
 * sources (Telegram accounts/channels and OFM web boards) exclusively.
 */
async function handle() {
  return NextResponse.json(
    {
      ok: false,
      error:
        'Corporate ATS board discovery is disabled. Manage OFM chatter Telegram and web sources via `npm run sources` or src/scrapers/sources.ts.',
    },
    { status: 410 },
  );
}

export const GET = handle;
export const POST = handle;
