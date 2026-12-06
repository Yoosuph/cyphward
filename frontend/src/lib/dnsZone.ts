/**
 * Shared DNS zone and domain-input helpers so onboarding, Domains, and DNS
 * verification instructions always agree on the default DNS zone and relative
 * TXT host name.
 */

const WILDCARD_CLOUD_SUFFIXES = [
  'cloudapp.azure.com',
  'elb.amazonaws.com',
  'compute.amazonaws.com',
];

const THREE_LABEL_SUFFIXES = new Set([
  'cloudapp.azure.com',
  's3.amazonaws.com',
  'elb.amazonaws.com',
  'up.railway.app',
  'freedns.afraid.org',
]);

// Multi-label regional ccTLDs and common multi-tenant / dynamic-DNS suffixes.
const TWO_LABEL_SUFFIXES = new Set([
  // Regional / ccTLD second-level suffixes
  'com.ng', 'org.ng', 'net.ng', 'edu.ng', 'gov.ng', 'name.ng', 'mil.ng', 'sch.ng', 'i.ng',
  'co.ke', 'or.ke', 'ne.ke', 'go.ke', 'ac.ke',
  'co.za', 'org.za', 'net.za', 'gov.za', 'ac.za',
  'com.gh', 'org.gh', 'edu.gh', 'gov.gh',
  'co.tz', 'org.tz', 'co.ug', 'or.ug', 'co.rw', 'com.et', 'com.eg',
  'co.zm', 'co.zw', 'co.bw', 'co.na', 'co.mz', 'co.mw', 'co.ma',
  'com.ci', 'com.sn', 'com.cm',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'gov.au', 'co.nz', 'org.nz',
  'com.br', 'com.mx', 'co.in', 'co.jp', 'co.kr', 'co.id', 'com.sg', 'com.my', 'com.tr',
  'com.cn', 'net.cn', 'org.cn',
  // Cloud / PaaS / dynamic-DNS shared suffixes
  'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'r2.dev',
  'github.io', 'gitlab.io', 'herokuapp.com', 'onrender.com', 'fly.dev',
  'web.app', 'firebaseapp.com', 'appspot.com', 'run.app', 'koyeb.app',
  'webflow.io', 'framer.app', 'deno.dev', 'supabase.co',
  'azurewebsites.net', 'azurestaticapps.net', 'azurecontainerapps.io',
  'cloudfront.net', 'amazonaws.com', 'amplifyapp.com',
  'pythonanywhere.com', 'railway.app', 'repl.co', 'replit.app', 'glitch.me', 'surge.sh',
  'myshopify.com', 'squarespace.com', 'wixsite.com', 'wordpress.com', 'blogspot.com',
  'ngrok.io', 'ngrok.app', 'ngrok-free.app', 'trycloudflare.com', 'ondigitalocean.app',
  'mooo.com', 'us.to', 'uk.to', 'is-a.dev', 'js.org', 'pp.ua', 'eu.org',
  'no-ip.org', 'hopto.org', 'zapto.org', 'sytes.net', 'ddns.net', 'dynu.net', 'duckdns.org',
]);

/** Accept pasted URLs: drop scheme, path, query, hash, port, and trailing dot. */
export function cleanDomainInput(value: string): string {
  return value.trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
}

function matchedPublicSuffixLabelCount(labels: string[]): number {
  for (const wild of WILDCARD_CLOUD_SUFFIXES) {
    const wLabels = wild.split('.');
    const need = wLabels.length + 1;
    if (labels.length >= need && labels.slice(-wLabels.length).join('.') === wild) {
      return need;
    }
  }
  if (labels.length >= 3 && THREE_LABEL_SUFFIXES.has(labels.slice(-3).join('.'))) {
    return 3;
  }
  if (labels.length >= 2 && TWO_LABEL_SUFFIXES.has(labels.slice(-2).join('.'))) {
    return 2;
  }
  return 1;
}

/** True when `value` is a TLD or known multi-label public/shared suffix itself. */
export function isPublicSuffixName(value: string): boolean {
  const clean = cleanDomainInput(value);
  const labels = clean.split('.').filter(Boolean);
  if (labels.length < 2) return true;
  return labels.length <= matchedPublicSuffixLabelCount(labels);
}

/**
 * Best default DNS zone for a domain:
 * - root domains (example.com, acme.com.ng, app.vercel.app) -> themselves
 * - subdomains (www.example.com, portal.acme.com.ng) -> registrable parent zone
 */
export function defaultZoneForDomain(domain: string): string {
  const clean = cleanDomainInput(domain);
  const labels = clean.split('.').filter(Boolean);
  if (labels.length < 3) return clean;
  const suffixCount = matchedPublicSuffixLabelCount(labels);
  const rootLabelCount = suffixCount + 1;
  return labels.length > rootLabelCount ? labels.slice(-rootLabelCount).join('.') : clean;
}

/** True when the domain is already a registrable root domain (no parent zone). */
export function isRootDomain(domain: string): boolean {
  const clean = cleanDomainInput(domain);
  return defaultZoneForDomain(clean) === clean;
}

/** True when `zone` is a valid DNS zone containing `domain` (never a TLD or public suffix). */
export function isValidDnsZone(domain: string, zone: string): boolean {
  const cleanDomain = cleanDomainInput(domain);
  const cleanZone = cleanDomainInput(zone);
  if (!cleanZone || !cleanDomain) return false;
  if (isPublicSuffixName(cleanZone)) return false;
  return cleanDomain === cleanZone || cleanDomain.endsWith(`.${cleanZone}`);
}

/** Relative TXT host name inside `zone` (e.g. `_cyphward` or `_cyphward.www`). */
export function relativeVerificationHost(domain: string, zone = defaultZoneForDomain(domain)): string {
  const cleanDomain = cleanDomainInput(domain);
  const cleanZone = cleanDomainInput(zone);
  if (cleanZone && cleanDomain !== cleanZone && cleanDomain.endsWith(`.${cleanZone}`)) {
    const prefix = cleanDomain.slice(0, -(cleanZone.length + 1));
    return `_cyphward.${prefix}`;
  }
  return '_cyphward';
}

/** Normalized `cyphward-verification=<token>` TXT record value. */
export function formatVerificationValue(token?: string): string {
  if (!token) return '';
  return token.startsWith('cyphward-verification=') ? token : `cyphward-verification=${token}`;
}
