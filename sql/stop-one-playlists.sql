-- Stop One playlists: each artist's playlist lives on Stop One's own Spotify account and plays on their Stop One page.
-- Server-only tables (service role): row level security on, no policies.

-- the one Spotify account that owns every playlist (connected once by the StudioSound team)
create table if not exists public.spotify_company_auth (
  id int primary key,
  refresh_token text not null,            -- locked (AES-256-GCM), never sent to a browser
  spotify_user_id text,
  display_name text,
  connected_by uuid,
  connected_at timestamptz not null default now()
);
alter table public.spotify_company_auth enable row level security;

-- one playlist per artist account
create table if not exists public.stop_one_playlists (
  owner_id uuid primary key,
  artist_name text,
  spotify_artist_id text,
  playlist_id text not null,
  playlist_url text not null,
  track_uris jsonb not null default '[]'::jsonb,
  auto_add boolean not null default true,   -- new releases go on top automatically
  page_linked boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.stop_one_playlists enable row level security;
