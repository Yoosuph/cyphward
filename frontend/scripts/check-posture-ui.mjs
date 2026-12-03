// Isolated Internal Posture UI verification: feature-flag states, AWS & M365 setup drawers,
// check detail drawer, responsive layout (1440/390/320), dark/light themes, and suspended protective disconnect.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { fileURLToPath } from 'node:url';
import { user, org, domain, overview, freshQuestions, members, DISCLAIMER, ORG_ZONE } from './lib/compliance-fixtures.mjs';

const DIST_DIR = fileURLToPath(new URL('../dist', import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const rel = pathname.replace(/^\/+/, '');
    let filePath = path.join(DIST_DIR, rel);
    if (!rel || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, 'app.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const PROVIDERS = {
  providers: [
    {
      id: 'aws',
      name: 'Amazon Web Services (AWS)',
      auth_mode: 'cross_account_assume_role',
      requires_static_secret: false,
      configured: true,
      collector_principal_arn: 'arn:aws:iam::313092058955:role/cyphward-posture-collector',
      allowed_regions: ['af-south-1', 'eu-west-1', 'us-east-1'],
      max_regions: 5,
      minimal_iam_policy: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: ['iam:GetAccountSummary'], Resource: '*' }] },
      checks: ['aws.iam.root_mfa_enabled', 'aws.s3.buckets_encrypted_at_rest'],
    },
    {
      id: 'microsoft_365',
      name: 'Microsoft 365 / Entra ID',
      auth_mode: 'single_tenant_app_registration',
      requires_static_secret: true,
      configured: true,
      required_permissions: [
        { permission: 'Organization.Read.All', purpose: 'Verify Entra tenant identity and verified domains.' },
        { permission: 'Policy.Read.All', purpose: 'Check Security Defaults and Conditional Access policies.' },
      ],
      checks: ['m365.identity.admin_mfa_enforced'],
    },
  ],
  max_connections_per_org: 5,
};

const AWS_PREP = {
  external_id: 'cw-ext-fixture-external-id-1234567890abcdef123456',
  prepare_token: 'fixture-signed-prepare-token-0123456789abcdefghijklmnopqrstuvwxyz',
  expires_in: 7200,
  collector_principal_arn: 'arn:aws:iam::313092058955:role/cyphward-posture-collector',
  trust_policy: {
    Version: '2012-10-17',
    Statement: [{
      Effect: 'Allow',
      Principal: { AWS: 'arn:aws:iam::313092058955:role/cyphward-posture-collector' },
      Action: 'sts:AssumeRole',
      Condition: { StringEquals: { 'sts:ExternalId': 'cw-ext-fixture-external-id-1234567890abcdef123456' } },
    }],
  },
  iam_policy: PROVIDERS.providers[0].minimal_iam_policy,
};

const CONNECTIONS = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    org_id: org.id,
    provider: 'aws',
    display_name: 'AWS Production',
    external_account_id: '123456789012',
    config: { role_arn: 'arn:aws:iam::123456789012:role/CyphwardReadOnlyPosture', regions: ['eu-west-1', 'af-south-1'] },
    external_id: 'cw-ext-prod',
    secret_hint: null,
    secret_expires_at: null,
    status: 'connected',
    last_tested_at: '2026-12-01T10:00:00Z',
    last_collected_at: '2026-12-01T11:00:00Z',
    last_error_code: null,
    last_error_summary: null,
    created_by: user.id,
    created_at: '2026-11-30T10:00:00Z',
    updated_at: '2026-12-01T11:00:00Z',
    disconnected_at: null,
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    org_id: org.id,
    provider: 'microsoft_365',
    display_name: 'Corporate Microsoft 365',
    external_account_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    config: { tenant_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', client_id: '12345678-1234-4123-8123-1234567890ab' },
    external_id: null,
    secret_hint: '****9f3a',
    secret_expires_at: '2026-12-10T23:59:59Z',
    status: 'connected',
    last_tested_at: '2026-12-01T10:05:00Z',
    last_collected_at: '2026-12-01T11:05:00Z',
    last_error_code: null,
    last_error_summary: null,
    created_by: user.id,
    created_at: '2026-11-30T10:05:00Z',
    updated_at: '2026-12-01T11:05:00Z',
    disconnected_at: null,
  },
];

const CHECKS = [
  {
    id: 'chk-1',
    org_id: org.id,
    connection_id: CONNECTIONS[0].id,
    run_id: 'run-1',
    provider: 'aws',
    check_key: 'aws.s3.buckets_encrypted_at_rest',
    title: 'S3 default encryption enabled',
    severity: 'high',
    status: 'fail',
    reason_code: 'unencrypted_buckets',
    summary: '1 of 4 S3 buckets lacks default encryption.',
    resources_evaluated: 4,
    resources_failing: 1,
    evidence: { buckets_checked: 4, unencrypted_count: 1 },
    remediation_hint: 'Enable SSE-S3 or SSE-KMS default encryption on every bucket.',
    observed_at: '2026-12-01T11:00:00Z',
    created_at: '2026-12-01T11:00:00Z',
    controls: ['ndpa.s39.encryption_at_rest'],
  },
  {
    id: 'chk-2',
    org_id: org.id,
    connection_id: CONNECTIONS[1].id,
    run_id: 'run-2',
    provider: 'microsoft_365',
    check_key: 'm365.identity.admin_mfa_enforced',
    title: 'Privileged administrator MFA registered',
    severity: 'critical',
    status: 'pass',
    reason_code: 'all_admins_mfa',
    summary: 'All 3 privileged administrators have MFA registered.',
    resources_evaluated: 3,
    resources_failing: 0,
    evidence: { admins_evaluated: 3, admins_without_mfa: 0 },
    remediation_hint: 'Require phishing-resistant MFA for every Entra admin role.',
    observed_at: '2026-12-01T11:05:00Z',
    created_at: '2026-12-01T11:05:00Z',
    controls: ['ndpa.s39.access_control_mfa'],
  },
];

const server = await startStaticServer();
let browser;
let activePage;
const errors = [];
const reqLog = [];
try {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  activePage = page;
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const t = m.text();
    // Expected browser network logs from intentional 403/404/503 test cases and aborted off-origin font requests.
    if (/Failed to load resource: (net::ERR_FAILED|the server responded with a status of (403|404|503))/.test(t)) return;
    errors.push(`console.error: ${t}`);
  });

  await page.evaluateOnNewDocument(u => {
    localStorage.setItem('cyphward-session', JSON.stringify({ access_token: 'mock', refresh_token: 'mock', user: u, _expires_at: Date.now() + 3600000 }));
    localStorage.setItem(`cyphward-tour-v1:${u.id}`, 'done');
    localStorage.setItem('cyphward-cookie-consent', 'accepted');
    localStorage.setItem('cyphward-welcome-sent', u.id);
  }, user);

  let mode = 'ready'; // 'disabled' | 'starter' | 'ready' | 'suspended'
  let failPrepare = false;
  let prepareCalls = 0;
  let lastCreatedPayload = null;
  let runPolls = 0;

  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = new URL(req.url());
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      if (p.includes('Posture')) reqLog.push(`ASSET ${req.method()} ${p}`);
      return url.origin === baseUrl ? void req.continue() : void req.abort();
    }
    reqLog.push(`API ${req.method()} ${p} (mode=${mode})`);

    if (p.endsWith('/auth/bootstrap')) {
      const suspended = mode === 'suspended';
      return void req.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user,
          email_verified: true,
          memberships: [{ org: { ...org, suspended, suspension_status: suspended ? 'suspended' : 'active' }, role: 'owner', domains: [domain] }],
        }),
      });
    }
    if (p.endsWith('/posture/overview') || p.endsWith('/posture/providers')) {
      if (mode === 'disabled') return void req.respond({ status: 404, contentType: 'application/json', body: '{"detail":"Not found."}' });
      if (mode === 'starter') return void req.respond({ status: 403, contentType: 'application/json', body: '{"detail":"Internal posture monitoring is part of the Growth plan."}' });
      const body = p.endsWith('/posture/providers')
        ? PROVIDERS
        : { connections: CONNECTIONS, summary: { pass: 1, fail: 1, not_evaluated: 0, not_applicable: 0, total: 2, active_connections: 2 }, checks: CHECKS };
      return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (p.endsWith('/posture/connections/aws/prepare')) {
      prepareCalls += 1;
      if (failPrepare) return void req.respond({ status: 503, contentType: 'application/json', body: '{"detail":"Temporarily unavailable"}' });
      return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(AWS_PREP) });
    }
    if (p.endsWith('/posture/connections') && req.method() === 'POST') {
      lastCreatedPayload = JSON.parse(req.postData() || '{}');
      return void req.respond({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          connection: CONNECTIONS[1],
          run: { id: 'run-new', org_id: org.id, connection_id: CONNECTIONS[1].id, kind: 'test', trigger_source: 'manual', status: 'queued', attempts: 0, max_attempts: 3, summary: null, error_code: null, error_summary: null, requested_by: user.id, requested_at: '2026-12-01T12:00:00Z', started_at: null, completed_at: null },
        }),
      });
    }
    if (p.endsWith('/posture/runs/run-new')) {
      runPolls += 1;
      return void req.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          run: { id: 'run-new', org_id: org.id, connection_id: CONNECTIONS[1].id, kind: 'test', trigger_source: 'manual', status: 'completed', attempts: 1, max_attempts: 3, summary: {}, error_code: null, error_summary: null, requested_by: user.id, requested_at: '2026-12-01T12:00:00Z', started_at: '2026-12-01T12:00:01Z', completed_at: '2026-12-01T12:00:02Z' },
          checks: [],
        }),
      });
    }
    if (p.endsWith('/compliance/overview')) {
      const ov = overview('growth');
      ov.groups.push({
        key: 'internal_security',
        title: 'Internal cloud and identity controls',
        locked: false,
        counts: { with_evidence: 1, present: 0, gap: 1, awaiting_input: 0, not_assessed: 0, applicable: 1 },
        requirement_count: 1,
        requirements: [{
          key: 'ndpa.s39.encryption_at_rest',
          group: 'internal_security',
          title: 'Cloud storage and database encryption at rest',
          summary: 'S3 and RDS encryption at rest.',
          clause: 'NDPA 2023 s.39',
          clause_verified: false,
          clause_label: 'NDPA 2023 s.39 (pending review)',
          evidence_type_labels: ['Cloud observed'],
          checks_performed: 'Read-only AWS control-plane encryption checks.',
          not_checked: 'Object contents or database rows.',
          freshness_days: 7,
          remediation_hint: 'Enable default encryption.',
          status: 'gap',
          status_label: 'Gap',
          reason: 'cloud_checks_failing',
          reason_text: 'One or more cloud checks reported a finding.',
          source: 'cloud_observed',
          source_label: 'Cloud observed',
          domains: [],
          findings: [],
          informational_findings: [],
          cloud_checks: [{
            connection_id: CONNECTIONS[0].id,
            connection_name: 'AWS Production',
            provider: 'aws',
            provider_label: 'AWS',
            check_key: 'aws.s3.buckets_encrypted_at_rest',
            title: 'S3 default encryption enabled',
            severity: 'high',
            status: 'fail',
            reason_code: 'unencrypted_buckets',
            summary: '1 of 4 S3 buckets lacks default encryption.',
            resources_evaluated: 4,
            resources_failing: 1,
            observed_at: '2026-12-01T11:00:00Z',
          }],
        }],
      });
      return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(ov) });
    }
    if (p.endsWith('/compliance/questionnaire')) {
      return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ disclaimer: DISCLAIMER, version: 'fixture', display_timezone: ORG_ZONE, answered: 1, questions: freshQuestions() }) });
    }
    if (p.endsWith('/compliance/reviewer/grants')) {
      return void req.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          grants: [{
            org_id: org.id, org_name: org.name, purpose: 'Annual NDPA review',
            expires_at: '2027-01-01T00:00:00Z', grant_id: 'g-rev-1',
            reviewer_type: 'dpco_practitioner', reviewer_type_label: 'DPCO practitioner',
            days_left: 20, details_required: false,
          }],
        }),
      });
    }
    if (p.endsWith('/compliance/reviewer/overview')) {
      const ov = overview('growth');
      ov.groups = [{
        key: 'internal_security',
        title: 'Internal cloud and identity controls',
        locked: false,
        counts: { with_evidence: 1, present: 0, gap: 1, awaiting_input: 0, not_assessed: 0, applicable: 1 },
        requirement_count: 1,
        requirements: [{
          key: 'ndpa.s39.encryption_at_rest',
          group: 'internal_security',
          title: 'Cloud storage and database encryption at rest',
          summary: 'S3 and RDS encryption at rest.',
          clause: 'NDPA 2023 s.39',
          clause_verified: false,
          clause_label: 'NDPA 2023 s.39 (pending review)',
          evidence_type_labels: ['Cloud observed'],
          checks_performed: null,
          not_checked: null,
          freshness_days: 7,
          remediation_hint: 'Enable default encryption.',
          status: 'gap',
          status_label: 'Gap',
          reason: 'cloud_checks_failing',
          reason_text: 'One or more cloud checks reported a finding.',
          source: 'cloud_observed',
          source_label: 'Cloud observed',
          domains: [],
          findings: [],
          informational_findings: [],
          cloud_checks: [{
            provider: 'aws',
            provider_label: 'AWS',
            check_key: 'aws.s3.buckets_encrypted_at_rest',
            title: 'S3 default encryption enabled',
            severity: 'high',
            status: 'fail',
            reason_code: 'unencrypted_buckets',
            summary: '1 of 4 S3 buckets lacks default encryption.',
            resources_evaluated: 4,
            resources_failing: 1,
            observed_at: '2026-12-01T11:00:00Z',
          }],
        }],
      }];
      return void req.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...ov,
          organisation: { id: org.id, name: org.name },
          grant: {
            id: 'g-rev-1', purpose: 'Annual NDPA review', expires_at: '2027-01-01T00:00:00Z',
            reviewer_type: 'dpco_practitioner', reviewer_type_label: 'DPCO practitioner',
            licence_number_asked: true,
            details: { firm_name: 'Review LLP', licence_number: 'NDPC-101', provided_at: '2026-12-01T00:00:00Z', label: 'As provided by the reviewer. Not checked by Cyphward.' },
            details_required: false,
          },
          progress: { reviewed_keys: [], clause_keys: [] },
          reviewer_note: 'Notes do not change any status.',
          internal_posture: {
            active_connections: 2,
            providers: ['aws', 'microsoft_365'],
            provider_labels: ['AWS', 'Microsoft 365'],
            counts: { pass: 1, fail: 1, not_evaluated: 0, not_applicable: 0, total: 2 },
            checks: [],
          },
        }),
      });
    }
    if (p.endsWith('/members')) return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(members) });
    if (p.endsWith('/domains')) return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify([domain]) });
    if (p.includes('/notifications')) return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ notifications: [], unread_count: 0 }) });
    if (p.includes('/platform/health')) return void req.respond({ status: 403, contentType: 'application/json', body: '{"detail":"Forbidden"}' });
    return void req.respond({ status: 200, contentType: 'application/json', body: '{}' });
  });

  // 1. Disabled feature flag (404) renders clean preview state on /cloud-security,
  //    and legacy /posture redirects cleanly to /cloud-security.
  mode = 'disabled';
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(`${baseUrl}/posture?case=disabled`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="posture-disabled"]', { timeout: 30000 });
  assert.ok(page.url().includes('/cloud-security'), `Expected /posture to redirect to /cloud-security, got ${page.url()}`);
  const disabledText = await page.evaluate(() => document.body.innerText);
  assert.ok(disabledText.includes('Cloud Security'), 'Expected Cloud Security heading');
  assert.ok(!/internal posture/i.test(disabledText), 'Legacy Internal Posture label should not appear');
  console.log('  ok  /posture redirects to /cloud-security and 404 disabled state renders cleanly');

  // 2. Starter / Growth plan (403) renders Scale plan gate.
  mode = 'starter';
  await page.goto(`${baseUrl}/cloud-security?case=starter`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="growth-gate"]', { timeout: 20000 });
  const gateText = await page.$eval('[data-testid="growth-gate"]', el => el.textContent || '');
  assert.ok(gateText.includes('Scale plan') && gateText.includes('Scale and Enterprise'), `Unexpected gate text: ${gateText}`);
  console.log('  ok  403 Starter/Growth plan renders Scale plan gate');

  // 3. Ready state across 1440 / 390 / 320 and dark + light themes.
  mode = 'ready';
  for (const theme of ['dark', 'light']) {
    for (const width of [1440, 390, 320]) {
      await page.setViewport({ width, height: 900 });
      await page.evaluate(t => { localStorage.setItem('cyphward-theme', t); document.documentElement.setAttribute('data-theme', t); }, theme);
      await page.goto(`${baseUrl}/cloud-security?case=${theme}-${width}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('[data-testid="posture-page"]', { timeout: 20000 });
      await page.waitForSelector('[data-testid="connection-card-aws"]', { timeout: 10000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${theme}@${width}px horizontal overflow: ${overflow}px`);
    }
  }
  console.log('  ok  no horizontal overflow across 1440/390/320 in dark & light themes');

  // 4. Guided Setup Drawer: AWS prepare + Terraform tab + M365 permissions + submit.
  const waitDrawerInView = () => page.waitForFunction(() => {
    const el = document.querySelector('.drawer.open');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left < window.innerWidth - 50;
  }, { timeout: 10000 });
  const clickVisible = async (sel) => {
    await page.waitForSelector(sel, { timeout: 10000 });
    await page.$eval(sel, el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.click(sel);
  };
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(`${baseUrl}/cloud-security?case=setup`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="connect-environment-btn"]', { timeout: 20000 });
  await page.click('[data-testid="connect-environment-btn"]');
  await waitDrawerInView();
  await page.waitForSelector('[data-testid="aws-connect-form"]', { timeout: 10000 });
  const awsText = await page.evaluate(() => document.body.innerText);
  assert.ok(awsText.includes(AWS_PREP.external_id), 'AWS ExternalId rendered');
  // Verify Terraform HCL uses jsonencode(...) rather than <<EOF heredoc.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Terraform HCL');
    btn?.click();
  });
  const tfText = await page.evaluate(() => document.body.innerText);
  assert.ok(tfText.includes('jsonencode(') && !tfText.includes('<<EOF'), 'Terraform uses jsonencode without <<EOF');
  await clickVisible('[data-testid="provider-pick-m365"]');
  await page.waitForSelector('[data-testid="m365-connect-form"]', { timeout: 10000 });
  const m365Text = await page.evaluate(() => document.body.innerText);
  assert.ok(m365Text.includes('Organization.Read.All') && m365Text.includes('Verify Entra tenant identity'), 'M365 permission + purpose rendered');

  await page.type('[data-testid="m365-connect-form"] input[placeholder*="Corporate"]', 'Treasury M365');
  const uuidInputs = await page.$$('[data-testid="m365-connect-form"] input[placeholder*="00000000"]');
  await uuidInputs[0].type('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  await uuidInputs[1].type('12345678-1234-4123-8123-1234567890ab');
  await page.type('[data-testid="m365-connect-form"] input[type="password"]', 'SuperSecret~Fixture123');
  await clickVisible('[data-testid="m365-connect-submit"]');
  await page.waitForFunction(() => !document.querySelector('.drawer.open'), { timeout: 10000 });
  assert.equal(lastCreatedPayload?.provider, 'microsoft_365');
  assert.equal(lastCreatedPayload?.display_name, 'Treasury M365');
  // H-2: Plaintext secret MUST NOT linger anywhere in DOM after drawer closes.
  const leakedSetup = await page.evaluate(() => document.body.innerHTML.includes('SuperSecret~Fixture123'));
  assert.equal(leakedSetup, false, 'M365 secret must not linger in DOM after SetupDrawer closes');
  console.log('  ok  AWS (jsonencode) & M365 setup drawers render, submit, and clear secrets cleanly');

  // 4b. Wait for live run poll to complete & re-enable Edit, then verify H-2 Edit drawer secret wipe + H-1 prepare 503 non-loop.
  await page.waitForFunction(
    id => {
      const btn = document.querySelector(`[data-testid="edit-btn-${id}"]`);
      return Boolean(btn && !btn.disabled);
    },
    { timeout: 10000 },
    CONNECTIONS[1].id,
  );
  assert.ok(runPolls >= 1, 'Live run poll should have completed and re-enabled Edit');
  await clickVisible(`[data-testid="edit-btn-${CONNECTIONS[1].id}"]`);
  await waitDrawerInView();
  await page.waitForSelector('[data-testid="edit-connection-form"]', { timeout: 10000 });
  await page.type('[data-testid="edit-connection-form"] input[type="password"]', 'RotatedSecret~ShouldWipe99');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.drawer.open'), { timeout: 10000 });
  const leakedEdit = await page.evaluate(() =>
    [...document.querySelectorAll('input')].some(i => i.value.includes('RotatedSecret~ShouldWipe99'))
    || document.body.innerHTML.includes('RotatedSecret~ShouldWipe99'),
  );
  assert.equal(leakedEdit, false, 'EditConnectionDrawer must wipe secret from DOM immediately on close');

  failPrepare = true;
  prepareCalls = 0;
  await page.goto(`${baseUrl}/cloud-security?case=prep-fail`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="connect-environment-btn"]', { timeout: 20000 });
  await page.click('[data-testid="connect-environment-btn"]');
  await waitDrawerInView();
  await new Promise(r => setTimeout(r, 600));
  assert.equal(prepareCalls, 1, `AWS prepare failure must fire once, not loop (got ${prepareCalls})`);
  failPrepare = false;
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.drawer.open'), { timeout: 10000 });
  console.log('  ok  Edit drawer wipes secrets on close and AWS prepare failure does not loop');

  // 5. Check Detail Drawer + Escape close.
  await clickVisible('[aria-label="Inspect S3 default encryption enabled for AWS Production"]');
  await waitDrawerInView();
  await page.waitForSelector('[data-testid="check-detail-drawer"]', { timeout: 10000 });
  const detailText = await page.$eval('[data-testid="check-detail-drawer"]', el => el.textContent || '');
  assert.ok(detailText.includes('NDPA s.39 — Encryption at rest'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.drawer.open'), { timeout: 10000 });
  console.log('  ok  Check detail drawer opens with NDPA mapping and closes on Escape');

  // 6. Suspended workspace: mutations disabled, protective Disconnect stays enabled.
  mode = 'suspended';
  await page.goto(`${baseUrl}/cloud-security?case=suspended`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="posture-page"]', { timeout: 20000 });
  await page.waitForSelector(`[data-testid="disconnect-btn-${CONNECTIONS[0].id}"]`, { timeout: 10000 });
  const connectDisabled = await page.$eval('[data-testid="connect-environment-btn"]', b => b.disabled);
  const collectDisabled = await page.$eval(`[data-testid="collect-btn-${CONNECTIONS[0].id}"]`, b => b.disabled);
  const disconnectDisabled = await page.$eval(`[data-testid="disconnect-btn-${CONNECTIONS[0].id}"]`, b => b.disabled);
  assert.equal(connectDisabled, true, 'Connect disabled while suspended');
  assert.equal(collectDisabled, true, 'Collect disabled while suspended');
  assert.equal(disconnectDisabled, false, 'Disconnect MUST remain enabled while suspended');
  console.log('  ok  Suspended workspace disables writes while keeping protective Disconnect enabled');

  // 7. Compliance page renders cloud_observed checks inside internal_security requirement.
  mode = 'ready';
  await page.goto(`${baseUrl}/comply`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="readiness-line"]', { timeout: 20000 });
  const clicked = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('[data-requirement-row] button')];
    const target = btns.find(b => b.textContent?.includes('Cloud storage and database encryption at rest'));
    if (!target) return false;
    target.click();
    return true;
  });
  assert.ok(clicked, 'internal_security requirement row found on /comply');
  await page.waitForSelector('[data-testid="cloud-checks-section"]', { timeout: 10000 });
  console.log('  ok  /comply renders Cloud observed checks and /posture link');

  // 8. External Reviewer (/reviews) renders allow-listed internal_posture summary + cloud_checks.
  await page.goto(`${baseUrl}/reviews`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="reviewer-internal-posture"]', { timeout: 20000 });
  await page.waitForSelector('[data-testid="reviewer-cloud-checks"]', { timeout: 10000 });
  const revText = await page.$eval('[data-testid="reviewer-internal-posture"]', el => el.textContent || '');
  assert.ok(revText.includes('Cloud Security') && revText.includes('AWS · Microsoft 365') && revText.includes('1 passing · 1 failing'));
  console.log('  ok  /reviews renders allow-listed Cloud Security summary and cloud checks');

  // 9. Public /pricing page renders Starter, Growth, Scale (₦120,000), and Enterprise (Custom) cleanly at 1440 & 390.
  for (const width of [1440, 390]) {
    await page.setViewport({ width, height: 900 });
    await page.goto(`${baseUrl}/pricing`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => document.body.innerText.includes('₦120,000'), { timeout: 15000 });
    const pricingText = await page.evaluate(() => document.body.innerText);
    assert.ok(pricingText.includes('₦15,000') && pricingText.includes('₦25,000') && pricingText.includes('₦120,000'), 'All 3 NGN tiers shown');
    assert.ok(pricingText.includes('Enterprise') && pricingText.includes('Custom'), 'Enterprise Custom tier shown');
    assert.ok(pricingText.includes('Cloud Security') && !/internal posture/i.test(pricingText), 'Plain Cloud Security copy on /pricing');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `/pricing@${width}px horizontal overflow: ${overflow}px`);
  }
  console.log('  ok  /pricing renders Starter/Growth/Scale/Enterprise with zero overflow');

  assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('; ')}`);
  console.log('posture-ui: all checks passed');
} catch (err) {
  if (activePage) {
    console.error('URL at failure:', activePage.url());
    console.error('Text at failure:', (await activePage.evaluate(() => document.body?.innerText || '')).slice(0, 800));
    console.error('Errors so far:', errors);
    console.error('Requests:', reqLog.slice(-25));
  }
  throw err;
} finally {
  if (browser) await browser.close();
  await server.close();
}
