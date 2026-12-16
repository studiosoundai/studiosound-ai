-- Comments and DMs from the artist's connected Instagram, Facebook and TikTok (bundle.social webhooks),
-- with Lil's drafted replies, plus comment-to-DM funnels. Server only (service role); no client access.
create table if not exists public.workspace_social_inbox (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  team_id text not null,
  kind text not null check (kind in ('comment', 'dm')),
  platform text not null,
  external_id text not null,            -- comment: bundle.social fetched comment id; dm: message id
  conversation_id text,                 -- dm only
  post_ref text,                        -- the post it belongs to (bundle post id or imported post id)
  author text,
  author_avatar text,
  body text not null default '',
  received_at timestamptz not null default now(),
  status text not null default 'new' check (status in ('new', 'drafted', 'replied', 'skipped', 'failed')),
  draft text,
  replied_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  unique (kind, external_id)
);
create index if not exists workspace_social_inbox_owner on public.workspace_social_inbox (owner_id, status, received_at desc);
alter table public.workspace_social_inbox enable row level security;

create table if not exists public.workspace_social_funnels (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  team_id text not null,
  platform text not null check (platform in ('instagram', 'facebook')),
  flow_id text not null,
  keyword text not null,
  message text not null,
  status text not null default 'active' check (status in ('active', 'paused')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, team_id, platform)
);
alter table public.workspace_social_funnels enable row level security;
