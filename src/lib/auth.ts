import type { NextAuthOptions } from 'next-auth';
import { getServerSession } from 'next-auth';
import GoogleProvider from 'next-auth/providers/google';
import { PrismaAdapter } from '@next-auth/prisma-adapter';
import { prisma } from '@/lib/db';

export interface AuthConfigStatus {
  hasDatabase: boolean;
  hasSecret: boolean;
  hasGoogle: boolean;
  missing: string[];
  ready: boolean;
}

/**
 * Inspect required sign-in environment variables at request time rather than at
 * module load, so hosts that inject bindings per request (or a fresh deploy
 * missing env vars) report the exact gap instead of crashing with a 500 digest.
 */
export function getAuthConfigStatus(): AuthConfigStatus {
  const hasDatabase = Boolean(process.env.DATABASE_URL?.trim());
  const hasSecret = Boolean(process.env.NEXTAUTH_SECRET?.trim() || process.env.AUTH_SECRET?.trim());
  const hasGoogle = Boolean(
    process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim(),
  );

  const missing: string[] = [];
  if (!hasDatabase) missing.push('DATABASE_URL');
  if (!hasSecret) missing.push('NEXTAUTH_SECRET');
  if (!process.env.GOOGLE_CLIENT_ID?.trim()) missing.push('GOOGLE_CLIENT_ID');
  if (!process.env.GOOGLE_CLIENT_SECRET?.trim()) missing.push('GOOGLE_CLIENT_SECRET');

  return {
    hasDatabase,
    hasSecret,
    hasGoogle,
    missing,
    ready: missing.length === 0,
  };
}

/**
 * Google is the only sign-in method.
 *
 * Magic links were removed deliberately. They require an SMTP server, and
 * without one the app tells the user to check an inbox that will never receive
 * anything, which is worse than not offering the option at all. If email
 * sign-in comes back later, it needs a real mail provider configured first.
 */
export function getAuthOptions(): NextAuthOptions {
  const providers: NextAuthOptions['providers'] = [];

  if (process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim()) {
    providers.push(
      GoogleProvider({
        clientId: process.env.GOOGLE_CLIENT_ID.trim(),
        clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim(),
        allowDangerousEmailAccountLinking: true,
      }),
    );
  }

  return {
    adapter: PrismaAdapter(prisma) as NextAuthOptions['adapter'],
    providers,
    session: { strategy: 'database', maxAge: 60 * 60 * 24 * 30 },
    pages: { signIn: '/login', error: '/login' },
    callbacks: {
      async session({ session, user }) {
        if (session.user) (session.user as { id?: string }).id = user.id;
        return session;
      },
    },
    secret: process.env.NEXTAUTH_SECRET?.trim() || process.env.AUTH_SECRET?.trim(),

    // NextAuth swallows provider errors and redirects with a generic code, which
    // on a serverless host means the real cause never reaches you. Surfacing it
    // in the platform log costs nothing and leaks nothing: codes and messages
    // only, never tokens.
    logger: {
      error(code, metadata) {
        const detail =
          metadata instanceof Error
            ? `${metadata.name}: ${metadata.message}`
            : JSON.stringify(metadata)?.slice(0, 600);
        console.error(`[next-auth] ${code} :: ${detail}`);
      },
      warn(code) {
        console.warn(`[next-auth] warn ${code}`);
      },
      debug() {},
    },
  };
}

export async function auth() {
  const config = getAuthConfigStatus();
  if (!config.hasSecret || !config.hasDatabase) {
    const missing = [!config.hasDatabase && 'DATABASE_URL', !config.hasSecret && 'NEXTAUTH_SECRET']
      .filter(Boolean)
      .join(', ');
    console.error(`[auth] Session lookup skipped; missing environment variables: ${missing}`);
    return null;
  }

  try {
    return await getServerSession(getAuthOptions());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[auth] getServerSession failed: ${message}`);
    return null;
  }
}

/** The signed-in user id, or null. */
export async function currentUserId(): Promise<string | null> {
  const session = await auth();
  return (session?.user as { id?: string } | undefined)?.id ?? null;
}
