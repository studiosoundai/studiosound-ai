-- Pricing and billing (Dec 2026): cover top-up packs and the Label plan (a manager pays per artist).
-- Safe to run more than once.

-- Label plan: the manager's subscription and seat count; covered_by marks artists whose Premium a label pays for
alter table public.profiles add column if not exists label_subscription text;
alter table public.profiles add column if not exists label_seats int not null default 0;
alter table public.profiles add column if not exists covered_by uuid;
create index if not exists profiles_covered_by on public.profiles (covered_by) where covered_by is not null;

-- Top-up credits (e.g. +20 covers). Used only after the monthly limit runs out; they don't expire.
create table if not exists public.usage_credits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  tool text not null,
  granted int not null check (granted > 0),
  used int not null default 0 check (used >= 0),
  source text unique,                      -- Stripe checkout session id, so a pack is never granted twice
  created_at timestamptz not null default now()
);
create index if not exists usage_credits_user on public.usage_credits (user_id, tool);
alter table public.usage_credits enable row level security;
drop policy if exists "own credits" on public.usage_credits;
create policy "own credits" on public.usage_credits for select using (auth.uid() = user_id);

-- Grant a pack (idempotent by source)
create or replace function public.grant_credit(p_user uuid, p_tool text, p_amount int, p_source text)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  insert into public.usage_credits (user_id, tool, granted, source) values (p_user, p_tool, p_amount, p_source)
  on conflict (source) do nothing;
  return found;
end $$;

-- Use one credit, oldest pack first. Returns false when none are left.
create or replace function public.use_credit(p_user uuid, p_tool text)
returns boolean language plpgsql security definer set search_path = public as $$
declare cid uuid;
begin
  select id into cid from public.usage_credits
   where user_id = p_user and tool = p_tool and used < granted
   order by created_at limit 1 for update skip locked;
  if cid is null then return false; end if;
  update public.usage_credits set used = used + 1 where id = cid;
  return true;
end $$;

-- Re-apply a live gift for one account (used when a label stops covering an artist)
create or replace function public.gift_apply_user(p_user uuid)
returns text language plpgsql security definer set search_path = public as $$
declare e text;
begin
  select email into e from auth.users where id = p_user;
  if e is null then return null; end if;
  return public.gift_apply(e);
end $$;

revoke execute on function public.grant_credit(uuid, text, int, text) from public, anon, authenticated;
revoke execute on function public.use_credit(uuid, text) from public, anon, authenticated;
revoke execute on function public.gift_apply_user(uuid) from public, anon, authenticated;
