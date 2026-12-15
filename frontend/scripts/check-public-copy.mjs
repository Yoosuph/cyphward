// Public copy guard: run after `npm run build`.
// Reads the prerendered public pages in dist/ and the public source files, and fails when
// marketing copy uses banned words ("evidence", compliance claims, continuous-monitoring
// claims) or is missing the end-to-end copy and legal caveats the design requires.
// Spec: docs/superpowers/specs/2026-12-11-public-site-end-to-end-design.md
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const FORBIDDEN = [/evidence/i, /\b(compliant|certified|certification|guarantee[sd]?|satisfies|fully meets)\b/i, /\bis (safe|secure)\b/i, /100% secure/i, /\bwatch(es|ing)?\b/i, /24\/7/, /always[- ]on/i];

const FOOTER_CAVEAT = 'Scan results are technical observations, not legal advice or a compliance determination.';
const INSTALL_NOTE = 'Your workspace gives you the full command with a one-time enrollment token.';
const FOOTER_ANCHORS = ['outside', 'inside', 'cloud', 'compliance', 'fix'];

const SENSOR_CHECKS = [
  'SMBv1 Protocol Enabled',
  'SMB Signing Not Required',
  'Anonymous or Cleartext LDAP Exposure',
  'Insecure Remote Administration (Telnet/WinRM/VNC/RDP-NLA)',
  'Unauthenticated Redis',
  'Unauthenticated Docker Daemon API',
  'Unauthenticated MongoDB',
  'Unauthenticated Elasticsearch / OpenSearch',
  'Unauthenticated Memcached',
  'Exposed Internal Admin Panels',
  'Cleartext or Anonymous FTP',
  'Weak Internal TLS or Expired Certificate',
];

const ROUTES = {
  '/': {
    text: [
      'FOR NIGERIAN BUSINESSES · SECURITY & COMPLIANCE',
      'End-to-end security and compliance, inside and out.',
      'No card required. Plan limits apply. Internal Security and Cloud Security are on Scale. Paid continuation is arranged manually.',
      'Check your domains from the outside.',
      'One command installs a sensor. Each scan maps your network live.',
      'Run read-only checks on your AWS and Microsoft 365 accounts.',
      'Track your NDPA readiness and share it with your DPO.',
      'Requirement references are pending professional review. Readiness packs support preparation; they are not legal advice, a compliance determination or a Compliance Audit Return. Ask a qualified adviser about applicability and filing.',
      INSTALL_NOTE,
      "you're ready",
    ],
    html: ['areas', 'outside', 'inside', 'cloud', 'compliance', 'fix'].map(id => `id="${id}"`),
  },
  '/pricing': {
    text: ['Start outside. Add inside and cloud.', 'What Internal Security checks cover.', ...SENSOR_CHECKS, 'NDPA readiness packs', INSTALL_NOTE],
    html: [],
  },
  '/about': { text: [], html: [] },
  '/contact': { text: [], html: [] },
  '/teams': { text: [], html: [] },
  '/scanner': { text: [], html: [] },
  '/health': { text: [], html: [] },
};

const SOURCES = [
  'src/pages/Landing.tsx',
  'src/pages/Pricing.tsx',
  'src/pages/About.tsx',
  'src/components/PublicFooter.tsx',
  'src/lib/publicPlans.ts',
  'src/components/IntroVideo.tsx',
];

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Text a visitor can be read or shown without it being in the page body: aria-label, title and alt values. */
function attributeText(html) {
  const values = [];
  for (const m of html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').matchAll(/\s(?:aria-label|title|alt)="([^"]*)"/gi)) values.push(m[1]);
  return visibleText(values.join(' . '));
}

/** Visible text of a prerendered page: no scripts or styles, tags removed, entities decoded. */
function visibleText(html) {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/[\s ]+/g, ' ')
    .replace(/ ([.,;:!?])/g, '$1')
    .trim();
}

function forbiddenHits(text) {
  const hits = new Set();
  for (const re of FORBIDDEN) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(global)) hits.add(m[0].toLowerCase());
  }
  return [...hits];
}

let failed = false;
const report = (subject, reasons) => {
  if (reasons.length) {
    failed = true;
    console.log(`FAIL ${subject}: ${reasons.join('; ')}`);
  } else {
    console.log(`PASS ${subject}`);
  }
};

for (const [route, required] of Object.entries(ROUTES)) {
  const file = route === '/' ? 'dist/index.html' : `dist${route}/index.html`;
  let html;
  try {
    html = readFileSync(new URL(file, `file://${root}/`), 'utf8');
  } catch {
    report(route, [`missing ${file} (run npm run build first)`]);
    continue;
  }
  const text = visibleText(html);
  const reasons = [];
  const hits = forbiddenHits(text);
  if (hits.length) reasons.push(`forbidden: ${hits.join(', ')}`);
  const attrHits = forbiddenHits(attributeText(html));
  if (attrHits.length) reasons.push(`forbidden in aria-label/title/alt: ${attrHits.join(', ')}`);
  const missingText = [FOOTER_CAVEAT, ...required.text].filter(s => !text.includes(s));
  if (missingText.length) reasons.push(`missing text: ${missingText.map(s => JSON.stringify(s)).join(', ')}`);
  const prefix = route === '/' ? '#' : '/#';
  const footerHrefs = FOOTER_ANCHORS.map(id => `href="${prefix}${id}"`);
  const missingHtml = [...footerHrefs, ...required.html].filter(s => !html.includes(s));
  if (missingHtml.length) reasons.push(`missing html: ${missingHtml.join(', ')}`);
  report(route, reasons);
}

// Legal pages are not marketing copy, so FORBIDDEN does not apply; they must name where data is hosted.
const LEGAL = {
  '/privacy': {
    // Supabase keeps a locked copy until the fallback period ends; then remove its line and forbid /supabase/i.
    text: ['Amazon Web Services (AWS)', 'Cape Town, South Africa', 'locked copy of our previous database', 'Vercel'],
    absent: [/supabase\s*—\s*hosts our database/i],
  },
};

for (const [route, required] of Object.entries(LEGAL)) {
  const file = `dist${route}/index.html`;
  let text;
  try {
    text = visibleText(readFileSync(new URL(file, `file://${root}/`), 'utf8'));
  } catch {
    report(route, [`missing ${file} (run npm run build first)`]);
    continue;
  }
  const reasons = [];
  const missing = required.text.filter(s => !text.includes(s));
  if (missing.length) reasons.push(`missing text: ${missing.map(s => JSON.stringify(s)).join(', ')}`);
  const present = required.absent.filter(re => re.test(text));
  if (present.length) reasons.push(`outdated text: ${present.map(re => re.source).join(', ')}`);
  report(route, reasons);
}

for (const file of SOURCES) {
  const source = readFileSync(new URL(file, `file://${root}/`), 'utf8');
  const hits = forbiddenHits(source);
  report(file, hits.length ? [`forbidden: ${hits.join(', ')}`] : []);
}

process.exit(failed ? 1 : 0);
