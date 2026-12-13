-- Artist Workspace: Lil Stoppp's inbox, crew emails and alerts.
-- Run once in the StudioSound Supabase project (SQL editor). Safe to run again.
create table if not exists public.ss_inbox_threads (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  email text,                                             -- set only when the artist turns crew emails on (verified SS email)
  reply_key uuid unique not null default gen_random_uuid(), -- private reply address for email replies
  prefs jsonb not null default '{"weekly":true,"release":true,"alerts":true,"voice":false}'::jsonb,
  alert_state jsonb                                       -- what the alerts last saw (playlists, charts, orders)
);
alter table public.ss_inbox_threads add column if not exists prefs jsonb not null default '{"weekly":true,"release":true,"alerts":true,"voice":false}'::jsonb;
alter table public.ss_inbox_threads add column if not exists alert_state jsonb;
create table if not exists public.ss_inbox_messages (
  id bigint generated always as identity primary key,
  owner_id uuid not null references public.ss_inbox_threads(owner_id) on delete cascade,
  request_key text not null,
  role text not null check (role in ('artist','assistant')),
  channel text not null check (channel in ('app','email')),
  kind text not null default 'chat',                      -- chat | weekly | release | alert
  body text not null,
  created_at timestamptz not null default now(),
  emailed_at timestamptz,
  unique (owner_id, request_key, role)
);
alter table public.ss_inbox_messages add column if not exists kind text not null default 'chat';
alter table public.ss_inbox_messages add column if not exists emailed_at timestamptz;
alter table public.ss_inbox_threads enable row level security;
alter table public.ss_inbox_messages enable row level security;
revoke all on public.ss_inbox_threads, public.ss_inbox_messages from anon, authenticated;
grant select, insert, update, delete on public.ss_inbox_threads, public.ss_inbox_messages to service_role;
grant usage, select on sequence public.ss_inbox_messages_id_seq to service_role;
create index if not exists ss_inbox_history on public.ss_inbox_messages (owner_id, id desc);
