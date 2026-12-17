import { redirect } from 'next/navigation';
import { currentUserId } from '@/lib/auth';
import { getEntitlement, nextStep } from '@/lib/entitlement';
import { prisma } from '@/lib/db';
import { toList } from '@/lib/utils';
import { isCategory, type Category } from '@/lib/types';
import { SearchApp } from '@/components/app/search-app';

export const metadata = { title: 'Search' };
export const dynamic = 'force-dynamic';

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ welcome?: string }>;
}) {
  const params = await searchParams;
  const userId = await currentUserId();
  const entitlement = await getEntitlement(userId);

  if (!entitlement.signedIn || !entitlement.onboarded) {
    redirect(nextStep(entitlement));
  }

  const profile = await prisma.profile.findUnique({ where: { userId: userId! } });

  const categories = toList(profile?.categories).filter(isCategory) as Category[];

  return (
    <SearchApp
      justOnboarded={params.welcome === '1'}
      defaults={{
        categories,
        roles: toList(profile?.roles),
        locations: toList(profile?.locations),
        remoteOnly: profile?.remoteOnly ?? false,
        seniority: profile?.seniority ?? null,
        salaryMin: profile?.minSalary ?? null,
      }}
    />
  );
}
