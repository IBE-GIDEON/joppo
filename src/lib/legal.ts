/**
 * Details used across the Terms of Service and Privacy Policy.
 *
 * Everything here is written to match what the code actually does, so if you
 * change how data is handled, change these pages too.
 */
export const LEGAL = {
  legalEntity: 'Joppo',

  contactEmail: 'prevearchiveapp@gmail.com',
  contactLabel: 'Joppo Support',

  jurisdiction: 'the Federal Republic of Nigeria',
  address: '',

  productName: 'Joppo',
  siteUrl: 'https://joppo.vercel.app',

  lastUpdated: '17 December 2026',

  /** Third parties that process user data, listed in the privacy policy. */
  processors: [
    { name: 'Vercel', role: 'hosts the website and serves every page', region: 'Frankfurt, Germany' },
    { name: 'Supabase', role: 'stores accounts, search preferences and saved items', region: 'Frankfurt, Germany' },
    { name: 'Google', role: 'verifies your identity when you sign in', region: 'Global' },
  ],
} as const;
