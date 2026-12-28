import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAndCount, refundUse, accountUser } from '../api/_usage.js';
import art from '../api/generate-art.js';
import artB from '../api/generate-art-gemini.js';
import merch from '../api/generate-merch.js';

const owner = '11111111-1111-4111-8111-111111111111';
const manager = '22222222-2222-4222-8222-222222222222';
const req = (body = {}, acting = false) => ({ method: 'POST', body, headers: {
  authorization: 'Bearer test', ...(acting ? { 'x-act-as': owner } : {})
} });
const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
function mock(t, options = {}) {
  const calls = [], grants = [];
  process.env.SUPABASE_URL = 'https://db.test'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
  process.env.FOUNDER_EMAILS = options.founder ? 'owner@test.invalid' : '';
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push(String(url));
    if (url.includes('/auth/v1/user')) return Response.json({ id: options.acting ? manager : owner, email: 'owner@test.invalid' });
    if (url.includes('/managers?')) return Response.json(options.revoked ? [] : [{ owner_email: 'owner@test.invalid', access: options.access || 'view' }]);
    if (url.includes('/profiles?')) return Response.json([{ plan: options.plan || 'premium' }]);
    if (url.endsWith('/rpc/reserve_usage')) {
      const b = JSON.parse(init.body); grants.push(b);
      if (options.dbError) return Response.json({ error: 'unavailable' }, { status: 500 });
      if (options.limit) return Response.json({ ok: false, reason: 'limit_reached' });
      if (options.malformed) return Response.json({});
      return Response.json({ ok: true, reservation_id: b.p_reservation, credit: !!options.credit });
    }
    if (url.endsWith('/rpc/refund_usage')) return Response.json(true);
    if (url.includes('/generations')) return new Response(null, { status: 204 });
    if (url.includes('googleapis.com')) return options.providerFail ? Response.json({ error: { message: 'busy' } })
      : Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: 'YWJj' } }] } }] });
    if (url.includes('api.openai.com')) return options.providerFail ? Response.json({ error: { message: 'busy' } })
      : Response.json({ data: [{ b64_json: 'YWJj' }] });
    throw Error('Unexpected request: ' + url);
  });
  return { calls, grants };
}

test('view-only manager cannot generate or reserve allowance', async t => {
  const m = mock(t, { acting: true });
  assert.equal((await checkAndCount(req({}, true), 'cover_art')).status, 403);
  assert.equal(m.grants.length, 0);
});
test('view-only manager is blocked even on a founder account or free reuse', async t => {
  const m = mock(t, { acting: true, founder: true });
  assert.equal((await checkAndCount(req({}, true), 'cover_art', { freeIf: async () => true })).status, 403);
  assert.equal(m.grants.length, 0);
});
test('full manager uses artist allowance and keeps actor identity', async t => {
  const m = mock(t, { acting: true, access: 'full' });
  const result = await checkAndCount(req({}, true), 'cover_art');
  assert.equal(result.ok, true); assert.equal(result.actorId, manager); assert.equal(result.userId, owner);
  assert.equal(m.grants[0].p_user, owner); assert.equal(m.grants[0].p_limit, 300);
});
test('revoked manager is denied', async t => {
  mock(t, { acting: true, revoked: true });
  assert.equal((await checkAndCount(req({}, true), 'cover_art')).status, 403);
});
test('read-only account resolution still works for view managers; writes do not', async t => {
  mock(t, { acting: true });
  assert.equal((await accountUser(req({}, true))).id, owner);
  assert.equal((await accountUser(req({}, true), { write: true })).status, 403);
});
for (const [plan, limit] of [['free', 6], ['pro', 100], ['premium', 300]]) {
  test(`${plan} allowance stays unchanged`, async t => {
    const m = mock(t, { plan }); assert.equal((await checkAndCount(req(), 'cover_art')).ok, true);
    assert.equal(m.grants[0].p_limit, limit);
  });
}
test('founders and free reuse do not reserve or debit credits', async t => {
  const m = mock(t, { founder: true }); assert.equal((await checkAndCount(req(), 'cover_art')).founder, true);
  process.env.FOUNDER_EMAILS = '';
  assert.equal((await checkAndCount(req(), 'ads', { freeIf: async () => true })).free, true);
  assert.equal(m.grants.length, 0);
});
test('limit reached preserves 402 and top-up hint', async t => {
  mock(t, { limit: true }); const result = await checkAndCount(req(), 'cover_art');
  assert.equal(result.status, 402); assert.equal(result.topup, 'covers20');
});
for (const opt of ['dbError', 'malformed']) test(`accounting ${opt} fails closed`, async t => {
  const m = mock(t, { [opt]: true }); assert.equal((await checkAndCount(req(), 'cover_art')).status, 503);
  assert.equal(m.calls.filter(u => u.endsWith('/rpc/refund_usage')).length, 1);
  assert.ok(!m.calls.some(u => u.includes('increment_usage')));
});
test('refund uses original receipt rather than granting a fresh credit', async t => {
  const m = mock(t, { credit: true }); const gate = await checkAndCount(req(), 'cover_art');
  assert.equal(await refundUse(gate.userId, 'cover_art', gate.credit, gate.reservationId), true);
  assert.ok(!m.calls.some(u => u.includes('grant_credit')));
});
for (const [name, handler, body] of [['cover A', art, { prompt: 'A cover' }], ['cover B', artB, { prompt: 'A cover' }],
  ['merch', merch, { imageData: 'data:image/png;base64,YWJj', productType: 'T-shirt', color: 'Black' }]]) {
  test(`${name}: invalid input does not consume allowance`, async t => {
    const m = mock(t); const res = response(); await handler(req(), res);
    assert.equal(res.code, 400); assert.equal(m.grants.length, 0);
  });
  test(`${name}: provider failure refunds the reserved use`, async t => {
    const m = mock(t, { providerFail: true }); const res = response(); await handler(req(body), res);
    assert.equal(res.code, 500); assert.equal(m.grants.length, 1);
    assert.equal(m.calls.filter(u => u.endsWith('/rpc/refund_usage')).length, 1);
  });
  test(`${name}: successful output keeps its existing response shape`, async t => {
    const m = mock(t); const res = response(); await handler(req(body), res);
    assert.equal(res.code, 200); assert.match(res.body.data[0].url, /^data:image\/png;base64,/);
    assert.equal(m.calls.filter(u => u.endsWith('/rpc/refund_usage')).length, 0);
  });
}
