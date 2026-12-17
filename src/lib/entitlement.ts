import { prisma } from '@/lib/db';

export interface Entitlement {
  userId: string | null;
  signedIn: boolean;
  onboarded: boolean;
}

export const ANONYMOUS: Entitlement = {
  userId: null,
  signedIn: false,
  onboarded: false,
};

/**
 * Determine whether a user is signed in and has finished onboarding.
 */
export async function getEntitlement(userId: string | null): Promise<Entitlement> {
  if (!userId) return ANONYMOUS;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      profile: { select: { completedAt: true } },
    },
  });

  if (!user) return ANONYMOUS;

  return {
    userId: user.id,
    signedIn: true,
    onboarded: !!user.profile?.completedAt,
  };
}

/** Where a user belongs right now, given how far through setup they are. */
export function nextStep(e: Entitlement): '/login' | '/onboarding' | '/search' {
  if (!e.signedIn) return '/login';
  if (!e.onboarded) return '/onboarding';
  return '/search';
}
