-- ============================================================
-- Beyond The Classroom — migration v3: Flutterwave payments (N200 ticket)
-- Run ONCE in Supabase: Dashboard > SQL Editor. Safe to re-run.
-- Works on top of schema.sql / migration_v2.sql.
--
-- How it works now:
--   1. Submitting the form RESERVES a spot (payment_status = 'pending').
--   2. The reservation is held for 20 minutes. If unpaid, it expires and
--      the spot goes back to the batch automatically.
--   3. Once Flutterwave confirms payment, the row becomes 'paid' and only
--      then does the ticket PDF / check-in work.
-- Existing registrations are treated as already 'paid'.
-- ============================================================

-- ---- new columns ----
alter table registrations add column if not exists payment_status text not null default 'paid';  -- existing rows => paid
alter table registrations alter column payment_status set default 'pending';                       -- new rows => pending
alter table registrations add column if not exists tx_ref text;
alter table registrations add column if not exists flw_transaction_id text;
alter table registrations add column if not exists amount_paid numeric;
alter table registrations add column if not exists paid_at timestamptz;

alter table registrations drop constraint if exists registrations_payment_status_check;
alter table registrations add constraint registrations_payment_status_check
  check (payment_status in ('pending', 'paid', 'expired'));

-- One Flutterwave payment can only ever unlock one ticket
create unique index if not exists registrations_flw_tx_unique
  on registrations (flw_transaction_id) where flw_transaction_id is not null;

-- Same email can't hold two live registrations, but an EXPIRED one
-- shouldn't block them from trying again.
drop index if exists registrations_edition_email_unique;
create unique index registrations_edition_email_unique
  on registrations (edition_id, lower(email)) where payment_status <> 'expired';

-- ------------------------------------------------------------
-- Give back spots held by unpaid reservations older than 20 min
-- ------------------------------------------------------------
create or replace function release_stale_reservations(p_edition_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_edition editions%rowtype;
  v_released int;
  v_released_current int;
  v_new_total int;
  v_batch_count int;
begin
  select * into v_edition from editions where id = p_edition_id for update;
  if not found then return; end if;

  with released as (
    update registrations
    set payment_status = 'expired'
    where edition_id = p_edition_id
      and payment_status = 'pending'
      and created_at < now() - interval '20 minutes'
    returning batch_number
  )
  select count(*), count(*) filter (where batch_number = v_edition.current_batch)
  into v_released, v_released_current
  from released;

  if v_released = 0 then return; end if;

  v_new_total := greatest(v_edition.total_registered - v_released, 0);

  select count(*) into v_batch_count
  from registrations
  where edition_id = p_edition_id
    and batch_number = v_edition.current_batch
    and payment_status <> 'expired';

  update editions
  set total_registered = v_new_total,
      completed = (v_new_total >= max_batches * batch_size),
      is_open = case
        when v_released_current > 0 and v_batch_count < batch_size then true
        else is_open
      end
  where id = p_edition_id;
end;
$$;

grant execute on function release_stale_reservations(uuid) to anon, authenticated;

-- ------------------------------------------------------------
-- Public tally helper (registrations are admin-only under RLS, so the
-- homepage can't count them directly). Counts held + paid spots.
-- ------------------------------------------------------------
create or replace function edition_batch_count(p_edition_id uuid)
returns int
language sql
security definer
set search_path = public
stable
as $$
  select count(*)::int
  from registrations r
  join editions e on e.id = r.edition_id
  where r.edition_id = p_edition_id
    and r.batch_number = e.current_batch
    and r.payment_status <> 'expired';
$$;

grant execute on function edition_batch_count(uuid) to anon, authenticated;

-- ------------------------------------------------------------
-- register_applicant(): now RESERVES a spot (pending) instead of
-- issuing a ticket. Same 6-argument signature as before.
-- ------------------------------------------------------------
create or replace function register_applicant(
  p_edition_id uuid,
  p_full_name text,
  p_email text,
  p_phone text,
  p_photo_url text,
  p_department text
) returns registrations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_edition editions%rowtype;
  v_new_reg registrations%rowtype;
  v_existing registrations%rowtype;
  v_ticket_code text;
  v_batch_count int;
begin
  perform release_stale_reservations(p_edition_id);

  select * into v_edition from editions where id = p_edition_id for update;

  if v_edition.id is null then
    raise exception 'EDITION_NOT_FOUND';
  end if;

  -- Same email already has a live registration for this edition?
  select * into v_existing
  from registrations
  where edition_id = p_edition_id
    and lower(email) = lower(p_email)
    and payment_status <> 'expired';

  if found then
    if v_existing.payment_status = 'paid' then
      raise exception 'DUPLICATE_EMAIL';
    end if;
    -- Unpaid reservation: let them retry payment, and extend the hold.
    update registrations
    set full_name = p_full_name,
        phone = p_phone,
        department = p_department,
        photo_url = coalesce(p_photo_url, photo_url),
        created_at = now()
    where id = v_existing.id
    returning * into v_new_reg;
    return v_new_reg;
  end if;

  if v_edition.completed then
    raise exception 'EDITION_COMPLETED';
  end if;

  if not v_edition.is_open then
    raise exception 'BATCH_CLOSED';
  end if;

  select count(*) into v_batch_count
  from registrations
  where edition_id = p_edition_id
    and batch_number = v_edition.current_batch
    and payment_status <> 'expired';

  if v_batch_count >= v_edition.batch_size then
    update editions set is_open = false where id = p_edition_id;
    raise exception 'BATCH_CLOSED';
  end if;

  v_ticket_code := 'BTC-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));

  insert into registrations (edition_id, batch_number, full_name, email, phone, photo_url, department, ticket_code, payment_status)
  values (p_edition_id, v_edition.current_batch, p_full_name, p_email, p_phone, p_photo_url, p_department, v_ticket_code, 'pending')
  returning * into v_new_reg;

  v_batch_count := v_batch_count + 1;

  update editions
  set total_registered = total_registered + 1,
      is_open = case when v_batch_count >= v_edition.batch_size then false else is_open end,
      completed = case when (total_registered + 1) >= (max_batches * batch_size) then true else completed end
  where id = p_edition_id;

  return v_new_reg;
end;
$$;

grant execute on function register_applicant(uuid, text, text, text, text, text) to anon, authenticated;

-- ------------------------------------------------------------
-- confirm_payment(): flips a reservation to PAID. Idempotent, so the
-- redirect, the webhook and the lookup page can all call it safely.
-- SERVER ONLY: not granted to anon/authenticated, so nobody can mark
-- themselves as paid from the browser.
-- ------------------------------------------------------------
create or replace function confirm_payment(
  p_ticket_code text,
  p_flw_id text,
  p_amount numeric,
  p_tx_ref text
) returns registrations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reg registrations%rowtype;
  v_edition editions%rowtype;
  v_was text;
  v_batch_count int;
begin
  select * into v_reg from registrations where ticket_code = p_ticket_code;
  if not found then
    raise exception 'REG_NOT_FOUND';
  end if;

  -- Lock order matches register_applicant: edition first, then registration.
  select * into v_edition from editions where id = v_reg.edition_id for update;
  select * into v_reg from registrations where id = v_reg.id for update;

  if v_reg.payment_status = 'paid' then
    return v_reg;
  end if;

  v_was := v_reg.payment_status;

  update registrations
  set payment_status = 'paid',
      flw_transaction_id = p_flw_id,
      amount_paid = p_amount,
      tx_ref = p_tx_ref,
      paid_at = now()
  where id = v_reg.id
  returning * into v_reg;

  -- Paid AFTER the hold expired: the spot was released, so take it back.
  -- (They've paid, so they get the seat even if that tips a batch over by one.)
  if v_was = 'expired' then
    select count(*) into v_batch_count
    from registrations
    where edition_id = v_edition.id
      and batch_number = v_edition.current_batch
      and payment_status <> 'expired';

    update editions
    set total_registered = total_registered + 1,
        completed = ((total_registered + 1) >= max_batches * batch_size),
        is_open = case when v_batch_count >= batch_size then false else is_open end
    where id = v_edition.id;
  end if;

  return v_reg;
end;
$$;

revoke execute on function confirm_payment(text, text, numeric, text) from public, anon, authenticated;
