import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  hashPassword,
  verifyPassword,
  validatePasswordStrength,
  issueSessionToken,
  verifySessionToken,
  revokeSessionToken
} from './auth.ts';
import {
  sanitizeSafeExternalUrl,
  sanitizeSafePhone,
  SlidingWindowRateLimiter
} from '../src/utils/security.ts';
import { createResqApp } from '../server.ts';

test('Password hashing uses per-password salted scrypt and verifies timing-safely', async () => {
  const pw = 'ResQ#Bangla2026!';
  const hash1 = await hashPassword(pw);
  const hash2 = await hashPassword(pw);

  assert.ok(hash1.startsWith('scrypt$'));
  assert.notEqual(hash1, hash2);
  assert.equal(await verifyPassword(pw, hash1), true);
  assert.equal(await verifyPassword('WrongPass123!', hash1), false);
  assert.equal(await verifyPassword(pw, 'invalid-format'), false);

  assert.equal(validatePasswordStrength('short1').valid, false);
  assert.equal(validatePasswordStrength('onlylettersonlyletters').valid, false);
  assert.equal(validatePasswordStrength('ValidPass2026!').valid, true);
});

test('URL and phone sanitizers reject dangerous schemes and invalid phone inputs', () => {
  assert.equal(sanitizeSafeExternalUrl('javascript:alert(1)'), undefined);
  assert.equal(sanitizeSafeExternalUrl('data:text/html,<script>alert(1)</script>'), undefined);
  assert.equal(sanitizeSafeExternalUrl('https://github.com/resq-bd'), 'https://github.com/resq-bd');

  assert.equal(sanitizeSafePhone('<script>abc</script>'), '');
  assert.equal(sanitizeSafePhone('01712-345678'), '01712-345678');

  const limiter = new SlidingWindowRateLimiter(2, 60_000, 3);
  assert.equal(limiter.check('ip-1', 1000).allowed, true);
  assert.equal(limiter.check('ip-1', 1100).allowed, true);
  assert.equal(limiter.check('ip-1', 1200).allowed, false);
  // Eviction test when maxKeys exceeded
  assert.equal(limiter.check('ip-2', 1300).allowed, true);
  assert.equal(limiter.check('ip-3', 1400).allowed, true);
  assert.equal(limiter.check('ip-4', 1500).allowed, true);
});

test('Session tokens validate HMAC signature and revoke cleanly', () => {
  const issued = issueSessionToken({
    id: 'USR-TEST-1',
    name: 'Test Operator',
    email: 'op@resq.test',
    role: 'operator'
  });

  const verified = verifySessionToken(`Bearer ${issued.token}`);
  assert.ok(verified);
  assert.equal(verified?.role, 'operator');

  const tampered = `${issued.token.slice(0, -4)}AAAA`;
  assert.equal(verifySessionToken(`Bearer ${tampered}`), null);

  revokeSessionToken(`Bearer ${issued.token}`);
  assert.equal(verifySessionToken(`Bearer ${issued.token}`), null);
});

test('HTTP security headers, CORS, server-verified RBAC, and guest SOS boundaries hold end-to-end', async () => {
  const app = await createResqApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Removed config endpoint is no longer exposed
    const configRes = await fetch(`${baseUrl}/api/config/maps`);
    assert.equal(configRes.status, 404);

    // 2. Security headers present and X-Powered-By / X-Frame-Options absent
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-powered-by'), null);
    assert.equal(healthRes.headers.get('x-frame-options'), null);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(healthRes.headers.get('content-security-policy')?.includes("object-src 'none'"));

    // 3. Cross-origin state-changing request from untrusted origin is rejected (403)
    const corsBlock = await fetch(`${baseUrl}/api/emergencies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://untrusted.attacker.example'
      },
      body: JSON.stringify({ category: 'Flood', landmark: 'Test' })
    });
    assert.equal(corsBlock.status, 403);

    // 4. Guest SOS works without account and generates trackingCode
    const sosRes = await fetch(`${baseUrl}/api/emergencies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'Fire',
        landmark: 'Chawkbazar Intersection',
        reporterPhone: '01755512345',
        isAnonymous: false
      })
    });
    assert.equal(sosRes.status, 201);
    const sosJson = (await sosRes.json()) as {
      incident: { id: string };
      trackingCode: string;
    };
    assert.ok(sosJson.incident.id.startsWith('RESQ-2026-'));
    assert.equal(sosJson.trackingCode.length, 6);

    // 5. Spoofing ?role=super_admin & x-resq-role on bootstrap still masks phones & hides deliveryLogs
    const spoofBootstrap = await fetch(`${baseUrl}/api/bootstrap?role=super_admin`, {
      headers: { 'x-resq-role': 'super_admin' }
    });
    assert.equal(spoofBootstrap.status, 200);
    const bootJson = (await spoofBootstrap.json()) as {
      incidents: Array<{ id: string; reporterPhone?: string }>;
      safePeople: Array<{ phone: string }>;
      deliveryLogs: unknown[];
    };
    const foundInc = bootJson.incidents.find((i) => i.id === sosJson.incident.id);
    assert.ok(foundInc);
    assert.ok(foundInc?.reporterPhone?.includes('*'));
    assert.equal(bootJson.deliveryLogs.length, 0);
    assert.ok(bootJson.safePeople.every((p) => p.phone.includes('*')));

    // 6. Spoofing x-resq-role on privileged verify route is rejected with 401
    const unauthVerify = await fetch(
      `${baseUrl}/api/emergencies/${encodeURIComponent(sosJson.incident.id)}/verify`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-resq-role': 'operator'
        },
        body: JSON.stringify({ role: 'operator', operatorName: 'Spoofer' })
      }
    );
    assert.equal(unauthVerify.status, 401);

    // 7. Citizen self-registration ignores attempted privileged role injection
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Public Citizen',
        email: `citizen-${Date.now()}@example.com`,
        password: 'CitizenPass2026!',
        role: 'super_admin'
      })
    });
    assert.equal(regRes.status, 201);
    const regJson = (await regRes.json()) as {
      user: { role: string };
      token: string;
    };
    assert.equal(regJson.user.role, 'citizen');

    // Citizen token cannot access admin account list (403)
    const citizenOpsRes = await fetch(`${baseUrl}/api/ops/accounts`, {
      headers: { Authorization: `Bearer ${regJson.token}` }
    });
    assert.equal(citizenOpsRes.status, 403);

    // 8. Initial Super Admin claim succeeds once, then locks against second claim
    const claimEmail = `admin-${Date.now()}@resq-bd.org`;
    const claimRes = await fetch(`${baseUrl}/api/auth/claim-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Primary Commander',
        email: claimEmail,
        password: 'CommandPass2026!'
      })
    });
    assert.equal(claimRes.status, 201);
    const claimJson = (await claimRes.json()) as {
      user: { role: string };
      token: string;
    };
    assert.equal(claimJson.user.role, 'super_admin');

    const secondClaim = await fetch(`${baseUrl}/api/auth/claim-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Attacker Admin',
        email: `attacker-${Date.now()}@evil.example`,
        password: 'AttackerPass2026!'
      })
    });
    assert.equal(secondClaim.status, 403);

    // 9. Super Admin provisions Operator account & account listing omits passwordHash
    const opEmail = `operator-${Date.now()}@resq-bd.org`;
    const createOpRes = await fetch(`${baseUrl}/api/ops/accounts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claimJson.token}`
      },
      body: JSON.stringify({
        name: 'Duty Operator',
        email: opEmail,
        password: 'OperatorPass2026!',
        role: 'operator'
      })
    });
    assert.equal(createOpRes.status, 201);

    const listRes = await fetch(`${baseUrl}/api/ops/accounts`, {
      headers: { Authorization: `Bearer ${claimJson.token}` }
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    assert.ok(listJson.accounts.length >= 2);
    assert.ok(listJson.accounts.every((a) => !('passwordHash' in a)));

    // 10. Operator signs in, verifies incident, and is still forbidden from creating staff accounts
    const loginOpRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: opEmail, password: 'OperatorPass2026!' })
    });
    assert.equal(loginOpRes.status, 200);
    const opJson = (await loginOpRes.json()) as { token: string; user: { role: string } };
    assert.equal(opJson.user.role, 'operator');

    const authVerifyRes = await fetch(
      `${baseUrl}/api/emergencies/${encodeURIComponent(sosJson.incident.id)}/verify`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opJson.token}`
        },
        body: JSON.stringify({})
      }
    );
    assert.equal(authVerifyRes.status, 200);
    const verifiedBody = (await authVerifyRes.json()) as { incident: { status: string } };
    assert.equal(verifiedBody.incident.status, 'VERIFIED');

    const opCreateAdmin = await fetch(`${baseUrl}/api/ops/accounts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opJson.token}`
      },
      body: JSON.stringify({
        name: 'Unauthorized',
        email: `unauth-${Date.now()}@resq-bd.org`,
        password: 'OperatorPass2026!',
        role: 'super_admin'
      })
    });
    assert.equal(opCreateAdmin.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
