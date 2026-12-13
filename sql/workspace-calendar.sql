-- Artist Workspace: Google Calendar connection (one per artist, service role only).
-- Run once in the StudioSound Supabase project (SQL editor). Safe to run again.
create table if not exists public.workspace_google_calendars (
  user_id uuid primary key references auth.users(id) on delete cascade,
  refresh_secret text,          -- encrypted Google refresh grant
  pending_key text unique,
  browser_key text,
  verifier text,
  redirect text,
  expires_at timestamptz,
  processing boolean not null default false
);
alter table public.workspace_google_calendars add column if not exists redirect text;
alter table public.workspace_google_calendars enable row level security;
revoke all on public.workspace_google_calendars from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_google_calendars to service_role;
