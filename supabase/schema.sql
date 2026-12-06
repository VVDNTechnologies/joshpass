-- joshpass schema for Supabase. Run once in: Dashboard > SQL Editor (safe to re-run).
-- Access model: the tables are locked down completely. Desk phones and the dashboard can ONLY call the
-- SECURITY DEFINER functions below, which check the caller's Google sign-in. Scripts use a direct DB connection.

create table if not exists public.tickets (
  ticket_id   text primary key,
  emp_id      text not null,
  name        text not null,
  dept        text not null default '',
  location    text not null default '',
  status      text not null default 'ISSUED' check (status in ('ISSUED', 'USED', 'REVOKED')),
  issued_at   timestamptz not null default now(),
  used_at     timestamptz,
  gate_id     text,
  device_id   text,
  operator    text,
  scan_id     text,
  replaced_by text
);
-- Temporary exit / re-entry: 'outside' is true while a guest who has entered is out. status stays USED (= has entered).
alter table public.tickets add column if not exists outside   boolean not null default false;
alter table public.tickets add column if not exists out_at    timestamptz;
alter table public.tickets add column if not exists reentries integer not null default 0;
-- Contact details and the signed QR text (public data: it is what is printed on the card; the private key is never stored).
-- email/phone are never sent to scanner phones or the dashboard. phone = digits only with country code, e.g. 919876543210.
alter table public.tickets add column if not exists email                text;
alter table public.tickets add column if not exists phone                text;
alter table public.tickets add column if not exists qr                   text;
alter table public.tickets add column if not exists invite_requested_at  timestamptz;  -- admin asked for an email; scripts/send-invites.js sends it
alter table public.tickets add column if not exists invite_sent_on_email timestamptz;
alter table public.tickets add column if not exists whatsapp_sent_on     timestamptz;  -- the guest fetched the pass from the WhatsApp bot
create index if not exists tickets_phone_idx on public.tickets (phone) where phone is not null;
create index if not exists tickets_emp_idx  on public.tickets (emp_id);
create index if not exists tickets_used_idx on public.tickets (used_at) where used_at is not null;

-- Failures and offline events only (a successful scan is recorded on the ticket itself). Append-only.
create table if not exists public.scan_log (
  scan_id     text primary key,
  ts          timestamptz not null default now(),
  ticket_id   text,
  emp_id      text,
  gate_id     text,
  device_id   text,
  operator    text,
  result      text not null check (result in ('DUPLICATE', 'BAD_SIG', 'REVOKED', 'NOT_FOUND', 'OFFLINE_OK')),
  reason      text,
  offline     boolean not null default false,
  offline_dup boolean not null default false,
  first_gate  text,
  raw         text check (raw is null or length(raw) <= 100)
);
create index if not exists scan_log_ts_idx on public.scan_log (ts);
-- NOT_INSIDE: an exit scan for a guest who never entered or is already out.
alter table public.scan_log drop constraint if exists scan_log_result_check;
alter table public.scan_log add constraint scan_log_result_check
  check (result in ('DUPLICATE', 'BAD_SIG', 'REVOKED', 'NOT_FOUND', 'OFFLINE_OK', 'NOT_INSIDE'));

create table if not exists public.devices (
  device_id      text primary key,
  gate_id        text,
  operator       text,
  last_heartbeat timestamptz,
  last_scan_at   timestamptz,
  queued_offline integer,
  app_version    text,
  p95_ms         integer,
  n              integer
);

create table if not exists public.admins (email text primary key);
-- viewer: dashboard only. manager: dashboard + admin page (upload tickets, clear data). Existing rows become managers.
alter table public.admins add column if not exists role text not null default 'manager' check (role in ('viewer', 'manager'));

-- WhatsApp bot (Edge Function whatsapp-webhook, service role only).
create table if not exists public.bot_settings (
  id          integer primary key default 1 check (id = 1),
  enabled     boolean not null default false,
  event_name  text not null default '',
  event_date  text not null default '',
  info_text   text not null default '',
  help_text   text not null default ''
);
insert into public.bot_settings (id) values (1) on conflict do nothing;
create table if not exists public.wa_log (
  id     bigserial primary key,
  ts     timestamptz not null default now(),
  phone  text,
  msg_id text unique,
  kind   text not null,
  result text
);
create index if not exists wa_log_phone_ts_idx on public.wa_log (phone, ts);

alter table public.tickets  enable row level security;
alter table public.bot_settings enable row level security;
alter table public.wa_log       enable row level security;
alter table public.scan_log enable row level security;
alter table public.devices  enable row level security;
alter table public.admins   enable row level security;
-- No policies on purpose: anon/authenticated get nothing. Belt and braces:
revoke all on public.tickets, public.scan_log, public.devices, public.admins, public.bot_settings, public.wa_log from anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- Who may call what. Edit the domain list here to change who can operate a scanner.
-- app_metadata is set by Supabase Auth and cannot be edited by the user (user_metadata can), so we
-- require the account to have been created through Google, which has verified the address.
create or replace function public.is_operator() returns boolean
language sql stable set search_path = public as $$
  select coalesce(auth.jwt() ->> 'email', '') ~* '@(vvdntech\.com|vvdntech\.in)$'
     and coalesce(auth.jwt() -> 'app_metadata' ->> 'provider', '') = 'google'
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_operator()
     and exists (select 1 from public.admins a where lower(a.email) = lower(auth.jwt() ->> 'email'))
$$;

create or replace function public.is_manager() returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_operator()
     and exists (select 1 from public.admins a where lower(a.email) = lower(auth.jwt() ->> 'email') and a.role = 'manager')
$$;

-- ---------------------------------------------------------------------------------------------
-- Check-in: one atomic step. FOR UPDATE makes two desks racing for the same ticket queue up: exactly one
-- sees ISSUED and wins, the other gets DUPLICATE. Idempotent on p_scan_id (a phone that timed out and
-- then re-sends the same scan gets OK/OFFLINE_OK again instead of DUPLICATE).
-- p_used_at = null for a live scan; the scan time when flushing an offline queue.
-- p_dir 'in' (default): first entry, or re-entry for a guest who is temporarily out. 'out': mark a guest who is inside as out.
drop function if exists public.checkin(text, text, text, text, text, timestamptz);
create or replace function public.checkin(
  p_ticket_id text, p_emp_id text, p_scan_id text, p_gate text, p_device text, p_used_at timestamptz default null, p_dir text default 'in'
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  t      public.tickets;
  op     text := auth.jwt() ->> 'email';
  off    boolean := p_used_at is not null;
  okres  text := case when p_used_at is not null then 'OFFLINE_OK' else 'OK' end;
  at_ts  timestamptz;
  res    text;
  why    text;
  has_t  boolean;
  out    jsonb;
  who    jsonb;
begin
  if not public.is_operator() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if p_ticket_id is null or p_emp_id is null or length(p_ticket_id) > 16 or length(p_emp_id) > 16
     or coalesce(length(p_gate), 99) > 16 or coalesce(length(p_device), 99) > 32 or coalesce(length(p_scan_id), 99) > 64
     or p_dir not in ('in', 'out') then
    raise exception 'bad_request' using errcode = '22023';
  end if;
  at_ts := case when p_used_at is null then now() else least(now(), greatest(p_used_at, now() - interval '1 day')) end;

  select * into t from public.tickets where ticket_id = p_ticket_id for update;
  has_t := found;
  who := case when has_t then jsonb_build_object('name', t.name, 'dept', t.dept, 'location', t.location, 'emp_id', t.emp_id) else '{}'::jsonb end;

  if not has_t then
    res := 'NOT_FOUND';
  elsif t.emp_id <> p_emp_id then
    res := 'BAD_SIG'; why := 'EMP_MISMATCH';
  elsif t.status = 'REVOKED' then
    res := 'REVOKED';
  elsif t.scan_id = p_scan_id then
    -- the same scan sent again (phone timed out and retried): repeat the answer, change nothing
    return jsonb_build_object('result', okres, 'dir', case when t.outside then 'out' else 'in' end, 'replay', true) || who;
  elsif p_dir = 'out' then
    if t.status = 'USED' and not t.outside then
      update public.tickets set outside = true, out_at = at_ts, scan_id = p_scan_id, gate_id = p_gate, device_id = p_device, operator = op
       where ticket_id = p_ticket_id;
      return jsonb_build_object('result', okres, 'dir', 'out') || who;
    end if;
    res := 'NOT_INSIDE'; why := case when t.status = 'USED' then 'ALREADY_OUT' else 'NEVER_ENTERED' end;
  elsif t.status = 'USED' then
    if t.outside then
      update public.tickets set outside = false, reentries = reentries + 1, scan_id = p_scan_id, gate_id = p_gate, device_id = p_device, operator = op
       where ticket_id = p_ticket_id;
      return jsonb_build_object('result', okres, 'dir', 'in', 'reentry', true) || who;
    end if;
    res := 'DUPLICATE';
  else
    update public.tickets
       set status = 'USED', used_at = at_ts, outside = false,
           gate_id = p_gate, device_id = p_device, scan_id = p_scan_id, operator = op
     where ticket_id = p_ticket_id;
    return jsonb_build_object('result', okres, 'dir', 'in') || who;
  end if;

  insert into public.scan_log (scan_id, ticket_id, emp_id, gate_id, device_id, operator, result, reason, offline, offline_dup, first_gate)
  values (p_scan_id, p_ticket_id, p_emp_id, p_gate, p_device, op, res, why, off, off and res = 'DUPLICATE', t.gate_id)
  on conflict (scan_id) do nothing;

  out := jsonb_build_object('result', res, 'reason', why) || who;
  if res = 'DUPLICATE' then
    out := out || jsonb_build_object('used_at', (extract(epoch from t.used_at) * 1000)::bigint, 'gate_id', t.gate_id);
  end if;
  return out;
end $$;

-- Phone rejected a code locally (bad signature). Nothing else may be logged through here.
create or replace function public.log_event(
  p_scan_id text, p_result text, p_gate text, p_device text, p_raw text default null
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_operator() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if p_result <> 'BAD_SIG' or coalesce(length(p_scan_id), 99) > 64 or coalesce(length(p_gate), 99) > 16 or coalesce(length(p_device), 99) > 32 then
    raise exception 'bad_request' using errcode = '22023';
  end if;
  insert into public.scan_log (scan_id, gate_id, device_id, operator, result, raw)
  values (p_scan_id, p_gate, p_device, auth.jwt() ->> 'email', p_result, left(p_raw, 100))
  on conflict (scan_id) do nothing;
end $$;

create or replace function public.heartbeat(
  p_device text, p_gate text, p_queued integer, p_version text, p_p95 integer, p_n integer, p_last_scan timestamptz default null
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_operator() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if p_device is null or length(p_device) > 32 or coalesce(length(p_gate), 99) > 16 or coalesce(length(p_version), 0) > 16 then
    raise exception 'bad_request' using errcode = '22023';
  end if;
  insert into public.devices as d (device_id, gate_id, operator, last_heartbeat, last_scan_at, queued_offline, app_version, p95_ms, n)
  values (p_device, p_gate, auth.jwt() ->> 'email', now(), p_last_scan, p_queued, p_version, p_p95, p_n)
  on conflict (device_id) do update set
    gate_id = excluded.gate_id, operator = excluded.operator, last_heartbeat = now(),
    last_scan_at = coalesce(excluded.last_scan_at, d.last_scan_at), queued_offline = excluded.queued_offline,
    app_version = excluded.app_version, p95_ms = excluded.p95_ms, n = excluded.n;
end $$;

-- Dashboard: everything the live page needs in one call (admins only). Successful scans are pre-binned
-- per gate into 5-minute buckets so the payload stays small at peak.
create or replace function public.dashboard_snapshot(p_minutes integer default 60) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare since timestamptz := now() - make_interval(mins => least(greatest(p_minutes, 5), 240));
begin
  if not public.is_admin() then raise exception 'not_allowed' using errcode = '42501'; end if;
  return jsonb_build_object(
    'total',   (select count(*) from public.tickets where status in ('ISSUED', 'USED')),
    'entered', (select count(*) from public.tickets where status = 'USED'),
    'inside',  (select count(*) from public.tickets where status = 'USED' and not outside),
    'ok', coalesce((select jsonb_agg(jsonb_build_object('gate_id', gate_id, 't', b, 'n', n)) from (
        select gate_id, (extract(epoch from date_bin('5 minutes', used_at, timestamptz 'epoch')) * 1000)::bigint as b, count(*) as n
          from public.tickets where used_at >= since group by 1, 2) x), '[]'),
    'logs', coalesce((select jsonb_agg(to_jsonb(l) || jsonb_build_object('t', (extract(epoch from l.ts) * 1000)::bigint) order by l.ts) from (
        select * from public.scan_log where ts >= since order by ts desc limit 1000) l), '[]'),
    'devices', coalesce((select jsonb_agg(to_jsonb(d) || jsonb_build_object(
        'hb', coalesce((extract(epoch from d.last_heartbeat) * 1000)::bigint, 0),
        'ls', coalesce((extract(epoch from d.last_scan_at) * 1000)::bigint, 0))) from public.devices d), '[]'),
    'now', (extract(epoch from now()) * 1000)::bigint
  );
end $$;

-- Lock function execution down to signed-in users (the functions check the domain themselves).
revoke all on function public.is_operator(), public.is_admin(), public.is_manager(),
  public.checkin(text, text, text, text, text, timestamptz, text),
  public.log_event(text, text, text, text, text),
  public.heartbeat(text, text, integer, text, integer, integer, timestamptz),
  public.dashboard_snapshot(integer) from public, anon;
grant execute on function public.is_operator(), public.is_admin(), public.is_manager(),
  public.checkin(text, text, text, text, text, timestamptz, text),
  public.log_event(text, text, text, text, text),
  public.heartbeat(text, text, integer, text, integer, integer, timestamptz),
  public.dashboard_snapshot(integer) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- Roster pre-load: desk phones download emp_id -> name / dept / location ONCE, on office Wi-Fi before the event,
-- so an offline scan can still show who the ticket belongs to. One row per employee (their live ticket wins).
-- Sorted with collation "C" so the server and the phone agree on the order that the checksum is computed in.
create or replace function public.roster(p_after text default '', p_limit integer default 2000) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_operator() then raise exception 'not_allowed' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_array(emp_id, name, dept, location) order by emp_id collate "C")
    from (
      select distinct on (emp_id collate "C") emp_id, name, dept, location
        from public.tickets
       where emp_id collate "C" > coalesce(p_after, '')
       order by emp_id collate "C", (status = 'REVOKED'), issued_at desc
       limit least(greatest(p_limit, 1), 5000)
    ) r), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Admin page (web/admin): register tickets in bulk and wipe data. Admin only. The private key never reaches the server:
-- the browser generates the ticket ids, the server only stores them, and the browser signs the QR codes.
-- Per employee: already USED -> skipped; already ISSUED -> the existing ticket_id is returned (nothing inserted);
-- otherwise the new ticket is inserted. -> [{emp_id, ticket_id, status: 'created' | 'existing' | 'used'}]
create or replace function public.admin_issue_tickets(p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb; live public.tickets; out jsonb := '[]'::jsonb; em text; ph text;
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 1000 then raise exception 'bad_request'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    em := nullif(lower(btrim(coalesce(r ->> 'email', ''))), '');
    if em is not null and em !~ '^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$' then em := null; end if;
    ph := nullif(regexp_replace(coalesce(r ->> 'phone', ''), '\D', '', 'g'), '');
    if ph is not null and ph !~ '^[0-9]{8,15}$' then ph := null; end if;
    select * into live from public.tickets
     where emp_id = r ->> 'emp_id' and status in ('ISSUED', 'USED')
     order by (status = 'USED') desc, issued_at desc limit 1;
    if found then
      -- an existing guest keeps the ticket; a re-upload may fill in or correct the contact details
      update public.tickets set email = coalesce(em, email), phone = coalesce(ph, phone) where ticket_id = live.ticket_id;
      out := out || jsonb_build_object('emp_id', r ->> 'emp_id', 'ticket_id', live.ticket_id,
                                       'status', case when live.status = 'USED' then 'used' else 'existing' end);
    else
      insert into public.tickets (ticket_id, emp_id, name, dept, location, email, phone)
      values (r ->> 'ticket_id', r ->> 'emp_id', r ->> 'name', coalesce(r ->> 'dept', ''), coalesce(r ->> 'location', ''), em, ph);
      out := out || jsonb_build_object('emp_id', r ->> 'emp_id', 'ticket_id', r ->> 'ticket_id', 'status', 'created');
    end if;
  end loop;
  return out;
end $$;

-- Stores the signed QR text made in the browser, so the WhatsApp bot and the email script can deliver it without the private key.
-- The text must belong to the ticket (ticket id and employee id inside it match the row).
create or replace function public.admin_store_qr(p_rows jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 1000 then raise exception 'bad_request'; end if;
  update public.tickets t set qr = x.qr
    from jsonb_to_recordset(p_rows) as x(ticket_id text, qr text)
   where t.ticket_id = x.ticket_id and t.status <> 'REVOKED' and length(x.qr) <= 200
     and split_part(x.qr, '|', 2) = t.ticket_id and split_part(x.qr, '|', 3) = t.emp_id;
  get diagnostics n = row_count;
  return n;
end $$;

-- Who has been reached, for the admin page. "eligible" = has an email and a QR, and has not been emailed or fetched it on WhatsApp.
create or replace function public.admin_contact_stats() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  return (select jsonb_build_object(
    'total',      count(*),
    'with_email', count(*) filter (where email is not null),
    'with_phone', count(*) filter (where phone is not null),
    'no_email',   count(*) filter (where email is null),
    'no_contact', count(*) filter (where email is null and phone is null),
    'emailed',    count(*) filter (where invite_sent_on_email is not null),
    'whatsapp',   count(*) filter (where whatsapp_sent_on is not null),
    'queued',     count(*) filter (where invite_requested_at is not null and invite_sent_on_email is null),
    'missing_qr', count(*) filter (where qr is null),
    'eligible',   count(*) filter (where email is not null and qr is not null and invite_sent_on_email is null and whatsapp_sent_on is null))
  from public.tickets where status in ('ISSUED', 'USED'));
end $$;

-- Queue an email for everyone eligible. Nothing is sent from here: run `npm run send-invites` on the PC that has the SMTP settings.
create or replace function public.admin_request_invites() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  update public.tickets set invite_requested_at = coalesce(invite_requested_at, now())
   where status in ('ISSUED', 'USED') and email is not null and qr is not null
     and invite_sent_on_email is null and whatsapp_sent_on is null;
  select count(*) into n from public.tickets where invite_requested_at is not null and invite_sent_on_email is null and status in ('ISSUED', 'USED');
  return n;
end $$;

create or replace function public.admin_cancel_invites() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  update public.tickets set invite_requested_at = null where invite_requested_at is not null and invite_sent_on_email is null;
  get diagnostics n = row_count;
  return n;
end $$;

-- WhatsApp bot settings and counters for the admin page.
create or replace function public.admin_get_bot() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  return (select to_jsonb(b) from public.bot_settings b)
      || jsonb_build_object(
           'passes_sent',  (select count(*) from public.wa_log where kind = 'pass_sent'),
           'pass_failed',  (select count(*) from public.wa_log where kind = 'pass_failed'),
           'unregistered', (select count(*) from public.wa_log where kind = 'unregistered'));
end $$;

create or replace function public.admin_set_bot(p_enabled boolean, p_event_name text, p_event_date text, p_info text, p_help text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  update public.bot_settings set enabled = coalesce(p_enabled, false), event_name = left(coalesce(p_event_name, ''), 100),
         event_date = left(coalesce(p_event_date, ''), 100), info_text = left(coalesce(p_info, ''), 1000), help_text = left(coalesce(p_help, ''), 500)
   where id = 1;
end $$;

-- The bot (Edge Function, service role): one call per incoming WhatsApp message -> what to answer.
-- action: duplicate | disabled | help | unregistered | ambiguous | rate_limited | no_pass | info | pass
create or replace function public.bot_handle(p_phone text, p_msg_id text, p_text text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ph text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'); cmd text := lower(btrim(coalesce(p_text, '')));
        b public.bot_settings; n_emp integer; t public.tickets; act text; out jsonb;
begin
  if ph !~ '^[0-9]{8,15}$' then raise exception 'bad_phone' using errcode = '22023'; end if;
  if p_msg_id is not null then
    insert into public.wa_log (phone, msg_id, kind, result) values (ph, p_msg_id, 'in', 'received') on conflict (msg_id) do nothing;
    if not found then return jsonb_build_object('action', 'duplicate'); end if; -- Meta re-delivers when we answer slowly
  end if;
  select * into b from public.bot_settings where id = 1;
  if not b.enabled then return jsonb_build_object('action', 'disabled'); end if;

  if cmd = 'help' then
    insert into public.wa_log (phone, kind) values (ph, 'help');
    return jsonb_build_object('action', 'help', 'help_text', b.help_text);
  end if;

  select count(distinct emp_id) into n_emp from public.tickets where phone = ph and status in ('ISSUED', 'USED');
  if n_emp = 0 then
    insert into public.wa_log (phone, kind) values (ph, 'unregistered');
    return jsonb_build_object('action', 'unregistered', 'help_text', b.help_text);
  elsif n_emp > 1 then
    insert into public.wa_log (phone, kind) values (ph, 'ambiguous');
    return jsonb_build_object('action', 'ambiguous', 'help_text', b.help_text);
  end if;
  select * into t from public.tickets where phone = ph and status in ('ISSUED', 'USED') order by (status = 'USED') desc, issued_at desc limit 1;

  if cmd = 'info' then
    insert into public.wa_log (phone, kind) values (ph, 'info');
    return jsonb_build_object('action', 'info', 'name', t.name, 'event_name', b.event_name, 'event_date', b.event_date, 'info_text', b.info_text);
  end if;

  if t.qr is null then
    insert into public.wa_log (phone, kind) values (ph, 'no_pass');
    return jsonb_build_object('action', 'no_pass', 'name', t.name, 'help_text', b.help_text);
  end if;
  if (select count(*) from public.wa_log where phone = ph and kind = 'pass' and ts > now() - interval '1 hour') >= 5 then
    insert into public.wa_log (phone, kind) values (ph, 'rate_limited');
    return jsonb_build_object('action', 'rate_limited');
  end if;
  insert into public.wa_log (phone, kind) values (ph, 'pass');
  return jsonb_build_object('action', 'pass', 'name', t.name, 'emp_id', t.emp_id, 'dept', t.dept, 'location', t.location, 'qr', t.qr,
                            'event_name', b.event_name, 'event_date', b.event_date);
end $$;

-- Called after the pass image was (or was not) delivered.
create or replace function public.bot_mark(p_phone text, p_sent boolean) returns void
language plpgsql security definer set search_path = public as $$
declare ph text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
begin
  insert into public.wa_log (phone, kind) values (ph, case when p_sent then 'pass_sent' else 'pass_failed' end);
  if p_sent then
    update public.tickets set whatsapp_sent_on = now() where phone = ph and status in ('ISSUED', 'USED');
  end if;
end $$;
revoke all on function public.bot_handle(text, text, text), public.bot_mark(text, boolean) from public, anon, authenticated;
grant execute on function public.bot_handle(text, text, text), public.bot_mark(text, boolean) to service_role;


-- p_scope 'scans': forget all entries (tickets go back to ISSUED, scan log and device list emptied) - for trial runs.
-- p_scope 'all'  : delete every ticket as well. Admin accounts are never touched.
create or replace function public.admin_clear(p_scope text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare n_t integer := 0;
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if p_scope = 'scans' then
    update public.tickets set status = 'ISSUED', used_at = null, gate_id = null, device_id = null, operator = null, scan_id = null,
           outside = false, out_at = null, reentries = 0
     where status = 'USED';
    get diagnostics n_t = row_count;
  elsif p_scope = 'all' then
    delete from public.tickets where true;
    get diagnostics n_t = row_count;
    delete from public.wa_log where true;
  else
    raise exception 'bad_scope';
  end if;
  delete from public.scan_log where true;
  delete from public.devices where true;
  return jsonb_build_object('scope', p_scope, 'tickets', n_t);
end $$;
revoke all on function public.admin_clear(text) from public, anon;
grant execute on function public.admin_clear(text) to authenticated;
revoke all on function public.admin_issue_tickets(jsonb), public.admin_store_qr(jsonb), public.admin_contact_stats(), public.admin_request_invites(),
  public.admin_cancel_invites(), public.admin_get_bot(), public.admin_set_bot(boolean, text, text, text, text) from public, anon;
grant execute on function public.admin_issue_tickets(jsonb), public.admin_store_qr(jsonb), public.admin_contact_stats(), public.admin_request_invites(),
  public.admin_cancel_invites(), public.admin_get_bot(), public.admin_set_bot(boolean, text, text, text, text) to authenticated;

-- Access management from the admin page (managers only). The caller cannot remove or demote themselves, so the
-- last manager can never be locked out. Addresses must be on an operator domain (same list as is_operator()).
create or replace function public.admin_list_users() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('email', email, 'role', role) order by email) from public.admins), '[]'::jsonb);
end $$;

create or replace function public.admin_set_user(p_email text, p_role text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e text := lower(trim(p_email));
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if p_role not in ('viewer', 'manager') then raise exception 'bad_role'; end if;
  if e !~* '^[^@\s]+@(vvdntech\.com|vvdntech\.in)$' then raise exception 'bad_email'; end if;
  if e = lower(auth.jwt() ->> 'email') then raise exception 'cannot_change_self'; end if;
  insert into public.admins (email, role) values (e, p_role) on conflict (email) do update set role = excluded.role;
  return jsonb_build_object('email', e, 'role', p_role);
end $$;

create or replace function public.admin_remove_user(p_email text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e text := lower(trim(p_email));
begin
  if not public.is_manager() then raise exception 'not_allowed' using errcode = '42501'; end if;
  if e = lower(auth.jwt() ->> 'email') then raise exception 'cannot_change_self'; end if;
  delete from public.admins where lower(email) = e;
  return jsonb_build_object('email', e);
end $$;
revoke all on function public.admin_list_users(), public.admin_set_user(text, text), public.admin_remove_user(text) from public, anon;
grant execute on function public.admin_list_users(), public.admin_set_user(text, text), public.admin_remove_user(text) to authenticated;

-- Participant list for the dashboard: one row per employee with entry status (USED beats ISSUED beats REVOKED).
create or replace function public.participants(p_after text default '', p_limit integer default 5000) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not_allowed' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_array(emp_id, name, dept, location, status, (extract(epoch from used_at) * 1000)::bigint, gate_id, outside, reentries,
                                       email is not null, phone is not null, invite_sent_on_email is not null, whatsapp_sent_on is not null)
                     order by emp_id collate "C")
    from (
      select distinct on (emp_id collate "C") emp_id, name, dept, location, status, used_at, gate_id, outside, reentries, email, phone, invite_sent_on_email, whatsapp_sent_on
        from public.tickets
       where emp_id collate "C" > coalesce(p_after, '')
       order by emp_id collate "C", (status = 'USED') desc, (status = 'REVOKED'), issued_at desc
       limit least(greatest(p_limit, 1), 5000)
    ) r), '[]'::jsonb);
end $$;
revoke all on function public.participants(text, integer) from public, anon;
grant execute on function public.participants(text, integer) to authenticated;

-- Row count and SHA-256 of the whole roster; the phone recomputes it after downloading and refuses a mismatch.
-- The same short hash is shown on every phone, so the control desk can see at a glance that all hold the same roster.
create or replace function public.roster_info() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare n integer; txt text;
begin
  if not public.is_operator() then raise exception 'not_allowed' using errcode = '42501'; end if;
  select count(*), coalesce(string_agg(concat_ws(E'\t', emp_id, name, dept, location), E'\n' order by emp_id collate "C"), '')
    into n, txt
    from (select distinct on (emp_id collate "C") emp_id, name, dept, location
            from public.tickets order by emp_id collate "C", (status = 'REVOKED'), issued_at desc) r;
  return jsonb_build_object('count', n, 'hash', encode(sha256(convert_to(txt, 'UTF8')), 'hex'));
end $$;

revoke all on function public.roster(text, integer), public.roster_info() from public, anon;
grant execute on function public.roster(text, integer), public.roster_info() to authenticated;
