-- One row per automation that already ran for something (a release, a post, a calendar session), so the morning run
-- never repeats it. Server only.
create table if not exists public.workspace_autopilot (
  owner_id uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  ref text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (owner_id, kind, ref)
);
alter table public.workspace_autopilot enable row level security;
