-- Artist Workspace: Dev's release posts and daily clip drops to Instagram, Facebook, Threads and YouTube Shorts (through bundle.social).
-- Run once in the StudioSound Supabase project (SQL editor). Safe to run again.
create table if not exists public.workspace_social_posts (
  id uuid primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  release_key text not null,
  destination text not null check (destination in ('artist_fan_page','artist_own_page')),
  platform text not null,
  caption text not null,
  media_url text not null default '',
  media_path text not null default '',
  due_at timestamptz,
  status text not null default 'draft',
  revision integer not null default 1,
  channel_label text,
  channel_id text,
  profile_fingerprint text,
  provider_id text,
  public_url text,
  created_at timestamptz not null default now()
);
alter table public.workspace_social_posts add column if not exists series_id uuid;
alter table public.workspace_social_posts add column if not exists clip_index integer;
alter table public.workspace_social_posts drop constraint if exists workspace_social_posts_platform_check;
alter table public.workspace_social_posts add constraint workspace_social_posts_platform_check check (platform in ('instagram','facebook','threads','youtube','tiktok'));
create index if not exists workspace_social_posts_series on public.workspace_social_posts (owner_id, series_id, clip_index);
create index if not exists workspace_social_posts_release on public.workspace_social_posts (owner_id, release_key, created_at desc);
alter table public.workspace_social_posts enable row level security;
revoke all on public.workspace_social_posts from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_social_posts to service_role;

-- each artist's bundle.social team per destination (fan page / own page)
create table if not exists public.workspace_social_profiles (
  owner_id uuid not null references auth.users(id) on delete cascade,
  destination text not null check (destination in ('artist_fan_page','artist_own_page')),
  profile_id text not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, destination)
);
alter table public.workspace_social_profiles enable row level security;
revoke all on public.workspace_social_profiles from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_social_profiles to service_role;

-- private storage for covers attached to posts (each artist writes only in their own folder)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('workspace-post-media', 'workspace-post-media', false, 8388608, array['image/jpeg'])
on conflict (id) do nothing;
drop policy if exists "SS artist attaches own post media" on storage.objects;
create policy "SS artist attaches own post media" on storage.objects for insert to authenticated
with check (bucket_id = 'workspace-post-media' and (storage.foldername(name))[1] = auth.uid()::text);

-- social numbers (bundle.social analytics, Pro plan): one row per connected account per day, read by Dev's desk and Lil
create table if not exists public.workspace_social_snapshots (
  owner_id uuid not null references auth.users(id) on delete cascade,
  destination text not null check (destination in ('artist_fan_page','artist_own_page')),
  platform text not null,
  day date not null,
  label text,
  followers integer, following integer, views bigint, impressions bigint, likes bigint, comments bigint, post_count integer,
  followers_week_ago integer,
  measured_at timestamptz,
  pulled_at timestamptz not null default now(),
  primary key (owner_id, destination, platform, day)
);
create index if not exists workspace_social_snapshots_recent on public.workspace_social_snapshots (owner_id, day desc);
alter table public.workspace_social_snapshots enable row level security;
revoke all on public.workspace_social_snapshots from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_social_snapshots to service_role;
-- how each post / clip did
alter table public.workspace_social_posts add column if not exists stats jsonb;
alter table public.workspace_social_posts add column if not exists stats_at timestamptz;
