-- Apply before the webhook code. Server-only receipts and short account leases
-- serialize webhook work without holding a SQL connection across Stripe calls.
begin;
create table if not exists public.billing_event_receipts (
  event_id text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  processed_at timestamptz not null default now()
);
create table if not exists public.billing_event_locks (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  token uuid not null,
  expires_at timestamptz not null
);
alter table public.billing_event_receipts enable row level security;
alter table public.billing_event_locks enable row level security;
revoke all on public.billing_event_receipts, public.billing_event_locks from public, anon, authenticated;
grant select, insert, update, delete on public.billing_event_receipts, public.billing_event_locks to service_role;

create or replace function public.claim_billing_event(p_owner uuid, p_event text, p_token uuid)
returns text language plpgsql security invoker set search_path = '' as $$
begin
  if exists(select 1 from public.billing_event_receipts where event_id = p_event) then return 'processed'; end if;
  insert into public.billing_event_locks(owner_id, token, expires_at)
    values(p_owner, p_token, now() + interval '5 minutes')
    on conflict(owner_id) do update set token = excluded.token, expires_at = excluded.expires_at
    where public.billing_event_locks.expires_at < now();
  if not found then return 'busy'; end if;
  -- Recheck after acquiring the lease in case another request just completed.
  if exists(select 1 from public.billing_event_receipts where event_id = p_event) then
    delete from public.billing_event_locks where owner_id = p_owner and token = p_token;
    return 'processed';
  end if;
  return 'claimed';
end $$;

create or replace function public.finish_billing_event(p_owner uuid, p_event text, p_token uuid)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.billing_event_locks
    where owner_id = p_owner and token = p_token and expires_at > now() for update;
  if not found then raise exception 'Billing lease expired'; end if;
  insert into public.billing_event_receipts(event_id, owner_id) values(p_event, p_owner)
    on conflict(event_id) do nothing;
  delete from public.billing_event_locks where owner_id = p_owner and token = p_token;
  return true;
end $$;

create or replace function public.release_billing_event(p_owner uuid, p_token uuid)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  delete from public.billing_event_locks where owner_id = p_owner and token = p_token;
end $$;
revoke execute on function public.claim_billing_event(uuid,text,uuid) from public, anon, authenticated;
revoke execute on function public.finish_billing_event(uuid,text,uuid) from public, anon, authenticated;
revoke execute on function public.release_billing_event(uuid,uuid) from public, anon, authenticated;
grant execute on function public.claim_billing_event(uuid,text,uuid) to service_role;
grant execute on function public.finish_billing_event(uuid,text,uuid) to service_role;
grant execute on function public.release_billing_event(uuid,uuid) to service_role;
commit;
