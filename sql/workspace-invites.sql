-- Artist Workspace: invite-only access while Google reviews the app (Dec 2026).
-- Artists request an invite (or redeem a code) from the popup in the Studio; the owner approves on the Staff page.
-- Approved artists join the pilot (same as WORKSPACE_PILOT_USERS) and usually get a gifted Premium plan.
-- Safe to run more than once.

create table if not exists public.workspace_invites (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users(id) on delete cascade,
  email text not null,
  artist_name text,
  platform text,                 -- instagram | tiktok | youtube | x | other
  handle text,
  followers int,
  link text,                     -- their music (Spotify, YouTube, Apple Music...)
  genre text,
  note text,                     -- what they'd use it for
  status text not null default 'pending' check (status in ('pending','approved','declined')),
  code_used text,
  gift_months int,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by text
);
create index if not exists workspace_invites_status on public.workspace_invites (status, followers desc nulls last);
alter table public.workspace_invites enable row level security;
drop policy if exists "own invite" on public.workspace_invites;
create policy "own invite" on public.workspace_invites for select using (auth.uid() = user_id);

create table if not exists public.workspace_codes (
  code text primary key,                       -- stored upper-case
  max_uses int not null default 1 check (max_uses > 0),
  uses int not null default 0,
  gift_months int not null default 1,          -- Premium months that come with the code (0 = none)
  note text,
  active boolean not null default true,
  created_by text,
  created_at timestamptz not null default now()
);
alter table public.workspace_codes enable row level security;   -- no policies: server only

-- Redeem a code once per account, atomically. Returns the code row's gift_months, or null when the code can't be used.
create or replace function public.workspace_code_use(p_code text)
returns int language plpgsql security definer set search_path = public as $$
declare m int;
begin
  update public.workspace_codes set uses = uses + 1
   where code = upper(trim(p_code)) and active and uses < max_uses
   returning gift_months into m;
  return m;
end $$;
revoke execute on function public.workspace_code_use(text) from public, anon, authenticated;
