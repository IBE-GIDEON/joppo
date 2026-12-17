import { NextResponse } from 'next/server';
import { currentUserId } from '@/lib/auth';
import { runSearch, searchSchema } from '@/lib/search';
import { checkSearchLimit, rateHeaders } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) {
    return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  }

  // Checked before the search runs, so a caller over their burst limit never
  // costs a database query against the catalogue.
  const limit = await checkSearchLimit(req, { userId });

  if (!limit.ok) {
    return NextResponse.json(
      {
        error: 'Too many searches in a short time. Try again shortly.',
        reason: limit.reason,
        limit: limit.limit,
        retryAfter: limit.retryAfter,
      },
      { status: 429, headers: rateHeaders(limit) },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = searchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid search request.', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const result = await runSearch(parsed.data, userId);

  return NextResponse.json(
    { ...result, quota: { limit: limit.limit, remaining: limit.remaining } },
    { headers: { 'Cache-Control': 'private, no-store', ...rateHeaders(limit) } },
  );
}
