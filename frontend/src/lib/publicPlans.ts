/** Public prices shown on the marketing site. Kept in one place so the
 * homepage, onboarding, and /pricing cannot drift. These are not the in-app billing ledger. */
export type SelfServePlanId = 'starter' | 'growth' | 'scale';

export type PublicPlan = {
  id: SelfServePlanId;
  name: string;
  badge?: string;
  priceLabel: string;
  annualNote?: string;
  blurb: string;
  points: string[];
  featured?: boolean;
  cta: string;
};

export const PUBLIC_PLANS: PublicPlan[] = [
  {
    id: 'starter',
    name: 'Starter',
    priceLabel: '₦15,000',
    blurb: 'For one domain and one person working through external security findings.',
    points: [
      '1 domain · 1 member · 30 scans per calendar month',
      'DNS, email authentication, web headers, TLS and exposure checks',
      'Findings, remediation guidance and supported rechecks',
      '30 report/evidence units per calendar month',
      'Limited Compliance view: readiness counts and security measures',
    ],
    cta: 'TRY STARTER FOR 30 DAYS',
  },
  {
    id: 'growth',
    name: 'Growth',
    badge: 'TEAM + COMPLIANCE',
    priceLabel: '₦25,000',
    annualNote: '₦250,000 / year',
    blurb: 'For teams preparing external security and Nigerian data-protection evidence.',
    points: [
      'Everything in Starter',
      'Up to 10 domains · 25 members · 300 scans per calendar month',
      '300 report/evidence units per calendar month',
      'Compliance questionnaires, evidence owners and expiry reminders',
      'Incident records, document drafts and approval history',
      'Dated evidence packs and customer-granted reviewer access',
    ],
    cta: 'TRY GROWTH FOR 30 DAYS',
  },
  {
    id: 'scale',
    name: 'Scale',
    badge: 'CLOUD SECURITY',
    priceLabel: '₦120,000',
    annualNote: '₦1,200,000 / year (2 months free)',
    blurb: 'For fintechs and growing teams checking both public domains and internal AWS & Microsoft 365 security.',
    featured: true,
    points: [
      'Everything in Growth',
      'Cloud Security for up to 5 AWS & Microsoft 365 accounts (read-only)',
      'Internal Security: up to 2 customer-controlled internal network sensors (Linux/Windows)',
      'Up to 25 domains · 50 members · 1,000 scans per calendar month',
      '1,000 report/evidence units per calendar month',
      'Cloud-observed NDPA controls included in Evidence Packs & Reviewer views',
      'Extra cloud accounts available at ₦25,000 / 30 days each',
    ],
    cta: 'TRY SCALE FOR 30 DAYS',
  },
];

export const ENTERPRISE_PLAN = {
  id: 'enterprise' as const,
  name: 'Enterprise',
  badge: 'BANKS & REGULATED INSTITUTIONS',
  priceLabel: 'Custom',
  blurb: 'For commercial banks, Tier-1 PSPs, telcos and multi-account organizations with strict security and procurement requirements.',
  points: [
    'Unlimited domains, scans, reports and workspace members',
    'Multi-account AWS Organizations & Microsoft 365 Cloud Security (up to 50 accounts, expandable)',
    'Internal Security: up to 25 customer-controlled internal network & Active Directory sensors',
    'Dedicated isolated Cloud Security worker and custom IP allowlisting',
    'Vendor security review support, architecture packs and custom SLA',
    'Annual purchase order / invoice billing (NGN or USD equivalent)',
  ],
  cta: 'CONTACT SALES',
};
