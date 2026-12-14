-- Artist Workspace: "Hey Lil Stoppp…" release commands (one command -> a release run the crew works through).
-- Run once in the StudioSound Supabase project (SQL editor). Safe to run again.
create table if not exists public.workspace_release_runs (
  id uuid primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  command text not null,
  plan jsonb not null,
  steps jsonb not null default '{}'::jsonb,
  status text not null default 'running' check (status in ('running','waiting','approved','done','cancelled')),
  release_date date,
  stop_one_status text,                       -- scheduled -> swapped | reminded (release-day cron)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists workspace_release_runs_owner on public.workspace_release_runs (owner_id, created_at desc);
create index if not exists workspace_release_runs_day on public.workspace_release_runs (release_date) where stop_one_status = 'scheduled';
alter table public.workspace_release_runs enable row level security;
revoke all on public.workspace_release_runs from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_release_runs to service_role;
