import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Isolated PostgreSQL fixture, NOT a production schema dump. The rollout must
// verify these existing table/role assumptions against StudioSound before deploy.
const db = new PGlite();
const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const scalar = async (sql, params = []) => (await db.query(sql, params)).rows[0].value;
const reserve = (tool, limit, id = randomUUID(), month = '2026-12') => scalar('select public.reserve_usage($1,$2,$3,$4,$5) as value', [owner, month, tool, limit, id]);
const refund = (tool, id, user = owner) => scalar('select public.refund_usage($1,$2,$3) as value', [user, tool, id]);
before(async () => {
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    insert into auth.users values ('${owner}'), ('${other}');
    create table public.usage(user_id uuid not null references auth.users, month text not null, tool text not null, count integer not null default 0, primary key(user_id,month,tool));
    create table public.usage_credits(id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users, tool text not null, granted int not null, used int not null default 0, created_at timestamptz default now());
    grant usage on schema public to service_role, anon, authenticated;
    grant select, insert, update on public.usage, public.usage_credits to service_role;`);
  for (const file of ['usage-reservations.sql', 'billing-events.sql']) {
    const sql = await readFile(new URL('../sql/' + file, import.meta.url), 'utf8');
    await db.exec(sql); await db.exec(sql); // repeatable rollout
  }
  await db.exec('set role service_role');
});
after(async () => { await db.close(); });

test('SQL reservation admits exactly six of eight queued requests', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => reserve('concurrent', 6)));
  assert.equal(results.filter(r => r.ok).length, 6);
  assert.equal(await scalar("select count as value from public.usage where tool='concurrent'"), 6);
});
test('top-ups are debited once and repeated refunds restore the same pack once', async () => {
  const pack = randomUUID();
  await db.query('insert into public.usage_credits(id,user_id,tool,granted) values($1,$2,$3,1)', [pack, owner, 'topup']);
  const r = await reserve('topup', 0);
  assert.equal(r.credit, true); assert.equal((await reserve('topup', 0)).ok, false);
  await refund('topup', r.reservation_id); await refund('topup', r.reservation_id);
  assert.equal(await scalar('select used as value from public.usage_credits where id=$1', [pack]), 0);
  assert.equal(await scalar("select count as value from public.usage where tool='topup'"), 0);
});
test('repeated reservation ID does not charge twice', async () => {
  const id = randomUUID(); await reserve('repeat', 1, id); await reserve('repeat', 1, id);
  assert.equal(await scalar("select count as value from public.usage where tool='repeat'"), 1);
});
test('month rollover refund changes original month only', async () => {
  const old = await reserve('rollover', 1, randomUUID(), '2026-12');
  await reserve('rollover', 1, randomUUID(), '2027-01'); await refund('rollover', old.reservation_id);
  assert.equal(await scalar("select count as value from public.usage where tool='rollover' and month='2026-12'"), 0);
  assert.equal(await scalar("select count as value from public.usage where tool='rollover' and month='2027-01'"), 1);
});
test('refund cannot cross accounts or tools', async () => {
  const r = await reserve('ownership', 1);
  assert.equal(await refund('ownership', r.reservation_id, other), false);
  assert.equal(await refund('wrong', r.reservation_id), false);
  assert.equal(await scalar("select count as value from public.usage where tool='ownership'"), 1);
});
test('an unrelated reservation collision rolls back every debit', async () => {
  const id = randomUUID(); await reserve('original', 1, id);
  await assert.rejects(reserve('collision', 1, id));
  assert.equal(await scalar("select count(*)::int as value from public.usage where tool='collision'"), 0);
});
test('same account billing events serialize and completed events do not run twice', async () => {
  const a = randomUUID(), b = randomUUID();
  assert.equal(await scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_one', a]), 'claimed');
  assert.equal(await scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_two', b]), 'busy');
  assert.equal(await scalar('select finish_billing_event($1,$2,$3) as value', [owner, 'evt_one', a]), true);
  assert.equal(await scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_one', b]), 'processed');
});
test('failed billing work can be retried after releasing its lease', async () => {
  const a = randomUUID(), b = randomUUID();
  await scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_retry', a]);
  await scalar('select release_billing_event($1,$2) as value', [owner, a]);
  assert.equal(await scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_retry', b]), 'claimed');
  await scalar('select release_billing_event($1,$2) as value', [owner, b]);
});
test('expired leases recover; stale tokens cannot finish or release new work', async () => {
  const a = randomUUID(), b = randomUUID();
  await scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_expired', a]);
  await db.query("update billing_event_locks set expires_at=now()-interval '1 second' where owner_id=$1", [owner]);
  assert.equal(await scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_recovered', b]), 'claimed');
  await assert.rejects(scalar('select finish_billing_event($1,$2,$3) as value', [owner, 'evt_expired', a]));
  await scalar('select release_billing_event($1,$2) as value', [owner, a]);
  assert.equal(await scalar('select token as value from billing_event_locks where owner_id=$1', [owner]), b);
  await scalar('select release_billing_event($1,$2) as value', [owner, b]);
});
test('anonymous and signed-in clients cannot call accounting RPCs or read receipts', async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.exec('reset role; set role ' + role);
    try {
      await assert.rejects(reserve('forbidden', 100));
      await assert.rejects(db.query('select * from usage_reservations'));
      await assert.rejects(scalar('select claim_billing_event($1,$2,$3) as value', [owner, 'evt_forbidden', randomUUID()]));
    } finally { await db.exec('reset role; set role service_role'); }
  }
});
