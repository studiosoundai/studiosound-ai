-- Apply BEFORE deploying api/_usage.js. Additive: existing usage and credits
-- remain intact. Verify the existing usage unique key (user_id, month, tool).
begin;

create table if not exists public.usage_reservations (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  month text not null,
  tool text not null,
  credit_id uuid references public.usage_credits(id),
  refunded_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.usage_reservations enable row level security;
revoke all on public.usage_reservations from public, anon, authenticated;
grant select, insert, update on public.usage_reservations to service_role;

create or replace function public.reserve_usage(
  p_user uuid, p_month text, p_tool text, p_limit integer, p_reservation uuid
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare n integer; cid uuid; prior public.usage_reservations%rowtype;
begin
  if p_user is null or p_reservation is null or p_limit is null or p_limit < 0
    or p_month is null or p_month !~ '^\d{4}-(0[1-9]|1[0-2])$'
    or p_tool is null or length(p_tool) not between 1 and 80 then
    raise exception 'Invalid usage reservation';
  end if;
  insert into public.usage (user_id, month, tool, count)
    values (p_user, p_month, p_tool, 0)
    on conflict (user_id, month, tool) do nothing;
  -- The same row lock covers the allowance check, top-up debit and increment.
  select count into n from public.usage
    where user_id = p_user and month = p_month and tool = p_tool for update;
  select * into prior from public.usage_reservations where id = p_reservation;
  if found then
    if prior.user_id <> p_user or prior.month <> p_month or prior.tool <> p_tool then
      raise exception 'Reservation belongs to another request';
    end if;
    if prior.refunded_at is not null then raise exception 'Reservation already refunded'; end if;
    return jsonb_build_object('ok', true, 'reservation_id', prior.id, 'credit', prior.credit_id is not null);
  end if;
  if n >= p_limit then
    select id into cid from public.usage_credits
      where user_id = p_user and tool = p_tool and used < granted
      order by created_at, id limit 1 for update;
    if cid is null then return jsonb_build_object('ok', false, 'reason', 'limit_reached'); end if;
    update public.usage_credits set used = used + 1 where id = cid;
  end if;
  update public.usage set count = count + 1
    where user_id = p_user and month = p_month and tool = p_tool;
  insert into public.usage_reservations (id, user_id, month, tool, credit_id)
    values (p_reservation, p_user, p_month, p_tool, cid);
  return jsonb_build_object('ok', true, 'reservation_id', p_reservation, 'credit', cid is not null);
end $$;

create or replace function public.refund_usage(p_user uuid, p_tool text, p_reservation uuid)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare r public.usage_reservations%rowtype;
begin
  select * into r from public.usage_reservations
    where id = p_reservation and user_id = p_user and tool = p_tool;
  if not found then return false; end if;
  -- Same lock order as reserve_usage. Re-read the receipt after taking the lock.
  perform 1 from public.usage where user_id = p_user and month = r.month and tool = p_tool for update;
  select * into r from public.usage_reservations where id = p_reservation for update;
  if r.refunded_at is not null then return true; end if;
  update public.usage set count = greatest(0, count - 1)
    where user_id = p_user and month = r.month and tool = p_tool;
  if r.credit_id is not null then
    update public.usage_credits set used = greatest(0, used - 1) where id = r.credit_id;
  end if;
  update public.usage_reservations set refunded_at = now() where id = p_reservation;
  return true;
end $$;

revoke execute on function public.reserve_usage(uuid,text,text,integer,uuid) from public, anon, authenticated;
revoke execute on function public.refund_usage(uuid,text,uuid) from public, anon, authenticated;
grant execute on function public.reserve_usage(uuid,text,text,integer,uuid) to service_role;
grant execute on function public.refund_usage(uuid,text,uuid) to service_role;
commit;
