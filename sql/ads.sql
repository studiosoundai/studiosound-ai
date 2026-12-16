-- Ads: the artist pays the ad budget + StudioSound's 20% fee up front (Stripe); StudioSound launches the ad from its own
-- Meta ad account as a partnership ad on the artist's post, reports results, and refunds whatever budget wasn't spent.
create table if not exists public.workspace_ad_campaigns (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  post_id uuid not null,
  platform text not null default 'instagram',
  daily_cents integer not null check (daily_cents between 500 and 10000),
  days integer not null check (days between 1 and 30),
  budget_cents integer not null,
  fee_cents integer not null,
  total_cents integer not null,
  status text not null default 'pending_payment' check (status in ('pending_payment','paid','needs_permission','active','completed','rejected','refunded','canceled','failed')),
  checkout_id text,
  payment_intent text,
  meta_campaign_id text,
  meta_adset_id text,
  meta_ad_id text,
  starts_at timestamptz,
  ends_at timestamptz,
  results jsonb not null default '{}'::jsonb,
  refunded_cents integer not null default 0,
  attempts integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists workspace_ad_campaigns_owner on public.workspace_ad_campaigns (owner_id, created_at desc);
create index if not exists workspace_ad_campaigns_status on public.workspace_ad_campaigns (status);
alter table public.workspace_ad_campaigns enable row level security;
