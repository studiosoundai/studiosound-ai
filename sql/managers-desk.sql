-- Managers' desk: what each manager may do in an artist's account, and who did what.
-- Run once in the StudioSound Supabase project (SQL editor) after managers-setup.sql. Safe to run again.
--   view: see the artist's studio, releases, numbers, orders and crew messages
--   full: also run the crew for them (release runs, clip drops, Lil commands), approve and post
alter table public.managers add column if not exists access text not null default 'view';
alter table public.managers drop constraint if exists managers_access_check;
alter table public.managers add constraint managers_access_check check (access in ('view','full'));
-- who approved a post / started a release run when it wasn't the artist (manager's email)
alter table public.workspace_social_posts add column if not exists approved_by text;
alter table public.workspace_release_runs add column if not exists started_by text;
