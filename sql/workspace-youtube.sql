-- Artist Workspace: YouTube uploads from Dev's desk.
-- Run once in the StudioSound Supabase project (SQL editor), after the existing YouTube tables.
-- Safe to run again.
alter table public.youtube_links add column if not exists workspace_upload_channel text;
alter table public.youtube_links add column if not exists workspace_revenue_channel text;
create table if not exists public.workspace_youtube_uploads (
  owner_id uuid not null references auth.users(id) on delete cascade,
  id uuid not null,
  channel_id text not null,
  payload jsonb not null,
  session_secret text,
  video_id text,
  privacy text,
  publish_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (owner_id, id)
);
alter table public.workspace_youtube_uploads enable row level security;
revoke all on public.workspace_youtube_uploads from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_youtube_uploads to service_role;
