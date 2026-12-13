-- Studio Sound Artist Workspace, Phase 2. Run once in the StudioSound Supabase SQL editor.
-- 1) Crew desk results: private JSON files, each artist can only reach their own folder.
--    (Who can open the workspace is still decided on the server; this just stores what the desks made.)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('workspace-results', 'workspace-results', false, 16777216, array['application/json'])
on conflict (id) do nothing;

drop policy if exists "SS artist reads own crew results" on storage.objects;
create policy "SS artist reads own crew results" on storage.objects for select to authenticated
using (bucket_id = 'workspace-results' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "SS artist saves own crew results" on storage.objects;
create policy "SS artist saves own crew results" on storage.objects for insert to authenticated
with check (bucket_id = 'workspace-results' and (storage.foldername(name))[1] = auth.uid()::text);

-- 2) The artist's room (release, crew names, history), so it follows them across devices.
--    Only the server reads and writes it.
create table if not exists public.workspace_room_state (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  revision bigint not null check (revision > 0),
  state jsonb not null
);
alter table public.workspace_room_state enable row level security;
revoke all on public.workspace_room_state from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_room_state to service_role;
