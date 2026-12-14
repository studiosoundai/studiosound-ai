-- Managers' desk: a manager or label asks to manage an artist ("Add an artist").
-- Nothing is shared until the artist signs in with that email and taps Approve; then the normal manager link is made.
-- Run once in Supabase (SQL editor). Safe to run again.
create table if not exists public.manager_requests (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references auth.users(id) on delete cascade,
  manager_email text not null,
  manager_name text,
  artist_email text not null check (artist_email = lower(artist_email)),
  access text not null default 'view' check (access in ('view','full')),
  status text not null default 'pending' check (status in ('pending','approved','declined','cancelled')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create unique index if not exists manager_requests_one_pending on public.manager_requests (manager_id, artist_email) where status = 'pending';
create index if not exists manager_requests_for_artist on public.manager_requests (artist_email) where status = 'pending';
alter table public.manager_requests enable row level security;
revoke all on public.manager_requests from public, anon, authenticated;
grant select, insert, update, delete on public.manager_requests to service_role;
