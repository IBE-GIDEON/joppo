import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { currentUserId } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * Permanently delete the user account and all associated personal data
 * (sign-in credentials, sessions, profile preferences, saved listings, and
 * saved searches cascade-delete with the User record).
 */
export async function POST() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });

  try {
    await prisma.user.delete({ where: { id: userId } });

    return NextResponse.json({
      ok: true,
      message: 'Your account and personal data have been deleted.',
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message.slice(0, 200) : 'Could not delete the account.' },
      { status: 500 },
    );
  }
}
