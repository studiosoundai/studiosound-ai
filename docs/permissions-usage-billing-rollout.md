# Permissions, usage and billing repair

Prepared against main `4f17ad3f36bcb81e64ed83e1f795e702cf8aabaa`.

## Scope

- Shared generation gate rejects view-only managers before founder, free-reuse or quota bypasses. Owners and full managers retain access.
- Clipper and the older Release Watch / YouTube connection mutation endpoints use the same permission rule. Read-only account resolution remains available.
- Usage is reserved in one PostgreSQL transaction, including top-up selection, with an original-request receipt. Accounting errors return 503 before generation rather than continuing unmetered.
- Cover A, Cover B and merch validate required input before reserving. Their provider failure paths refund the receipt. Existing custom-clip and YouTube-audit refunds now use that receipt too.
- Subscription events use current Stripe state under a per-account lease, with processed-event receipts. Repeated or late events cannot blindly reapply a historical plan. The existing past_due grace policy, prices and plan limits are preserved.
- Canceled subscriptions restore existing gifts; unrelated gifts and label coverage are not overwritten by stale canceled events. Label seat synchronization checks live Stripe eligibility.
- The webhook retains its existing server-to-server event verification. No webhook secret or API version change is required by this patch.

## Required before production

The available Supabase connections currently expose Stop One and Zliing, not StudioSound (`ewkuvwokbyioqxnrzqbu`). No hosted schema, production balances, subscriptions or environment variables were changed. Do not deploy the new code before the SQL rollout below. There is deliberately no unsafe fallback to non-atomic metering.

1. Verify the project ID. Inspect live definitions of `usage`, `usage_credits`, `profiles`, `managers`, `gift_apply_user`, `gift_apply`, and role privileges. The fixture assumes `usage(user_id uuid, month text, tool text, count integer)` has a unique key on `(user_id, month, tool)`, and credit IDs are UUIDs. Confirm `service_role` can select/insert/update existing usage tables. Reconcile differences before executing SQL.
2. In an isolated database first, run `sql/usage-reservations.sql` and `sql/billing-events.sql`. These are additive setup scripts matching this repository's existing SQL workflow, not entries in an invented Supabase migration history. New RPCs use invoker privileges and are executable only by service_role. Review RLS/advisors on the actual project.
3. Apply the verified additive scripts to StudioSound before deploying the matching code. Existing usage, credits and prices are preserved. Verify privileges and sample operations inside a rollback transaction using a designated test account.
4. Verify the Stripe destination includes the existing checkout and subscription events, plus `checkout.session.async_payment_succeeded`, `customer.subscription.created`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, and `invoice.payment_failed` if not already enabled. Do not create duplicate destinations. Use a Stripe sandbox and matching test database for event replay checks.
5. Deploy and exercise owner, view-only manager, full manager, paid and free accounts. Check cover A/B, merch, failed generation, quota exhaustion, purchased top-up, cancellation-at-period-end, unpaid/recovery, gift restoration and label seats. Confirm existing response shapes, assets, and publishing remain intact. Keep preview deployments away from live billing/provider credentials for mutation tests.
6. Monitor `Usage reservation failed`, `Usage refund needs reconciliation`, and `Webhook processing failed`. A 5-minute billing lease exceeds the configured 60-second webhook runtime; failed work releases its lease, and crashes recover after expiry. Do not raise runtime above lease duration without revisiting this invariant.

## Validation and limits

Run `npm ci`, `npm test`, and `npm run check`. Tests use mocked external APIs and an isolated PGlite PostgreSQL fixture; they perform no purchases, generation calls, emails or production writes. PGlite queues transactions on a single connection: the tests exercise transactional SQL and concurrent application calls, but do not substitute for multiple-session hosted load testing or inspection of production RLS/triggers.

The patch does not repair background release processing or move browser rendering to a worker. It does not add an automatic refund for crashed invocations after a provider has already completed work; those require receipt/log reconciliation rather than blind refunds. Other generator-specific failure paths remain a follow-up. Refunds/disputes/fraud workflows and tax configuration remain outside this narrowly scoped subscription-state repair.

## Rollback

Revert the application commit if a smoke check fails. Leave the new additive tables/functions in place so receipts remain auditable; do not delete balances or ledger rows. The old code remains compatible with the existing tables, but reverting reintroduces the original quota/permission risks. Reconcile any uncertain request by its receipt ID before manually returning allowance. Never automatically replay paid ads or top-ups to test rollback.
