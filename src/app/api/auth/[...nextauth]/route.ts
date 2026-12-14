import { NextResponse, type NextRequest } from 'next/server';
import NextAuth from 'next-auth';
import { getAuthConfigStatus, getAuthOptions } from '@/lib/auth';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ nextauth: string[] }> };

async function handle(req: NextRequest, context: RouteContext) {
  const config = getAuthConfigStatus();
  if (!config.hasDatabase || !config.hasSecret) {
    const missing = [!config.hasDatabase && 'DATABASE_URL', !config.hasSecret && 'NEXTAUTH_SECRET']
      .filter(Boolean)
      .join(', ');
    return NextResponse.json(
      { error: `Authentication is not configured on this deployment. Missing: ${missing}.` },
      { status: 503 },
    );
  }

  const handler = NextAuth(getAuthOptions());
  return handler(req, context);
}

export { handle as GET, handle as POST };
