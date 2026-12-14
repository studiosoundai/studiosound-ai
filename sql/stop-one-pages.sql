-- Stop One artist pages: which Framer CMS row (slug) belongs to which StudioSound artist.
-- Lil uses it on release day to switch the artist's page to the new release. Run once; safe to run again.
create table if not exists public.stop_one_pages (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,80}$'),
  created_at timestamptz not null default now()
);
alter table public.stop_one_pages enable row level security;
revoke all on public.stop_one_pages from public, anon, authenticated;
grant select, insert, update, delete on public.stop_one_pages to service_role;

-- 1865 Black Flag (pilot)
insert into public.stop_one_pages (owner_id, slug)
select id, '1865-black-flag' from auth.users where lower(email) = '1865management@gmail.com'
on conflict (owner_id) do update set slug = excluded.slug;
