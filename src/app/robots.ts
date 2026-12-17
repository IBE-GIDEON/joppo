import type { MetadataRoute } from 'next';
import { LEGAL } from '@/lib/legal';

/**
 * Crawlers get the marketing and policy pages only. Everything behind sign-in
 * is personalised and redirects unauthenticated visitors.
 */
export default function robots(): MetadataRoute.Robots {
  const base = process.env.NEXTAUTH_URL?.trim() || LEGAL.siteUrl;

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/search', '/onboarding', '/login', '/admin'],
      },
    ],
    sitemap: `${base}/sitemap.xml`,
  };
}
