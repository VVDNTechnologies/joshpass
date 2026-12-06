-- Behaviour test for schema.sql. Run in the SQL Editor (or psql) AFTER schema.sql. It writes test rows and
-- rolls everything back, so it is safe on the real project. Any failure raises an exception.
begin;
do $$
declare r jsonb; page jsonb; info jsonb; after text := ''; rows_n int := 0; txt text := ''; base_total int; base_entered int; base_bins int; base_dups int; base_out int;
        op  text := '{"email":"desk1@vvdntech.com","app_metadata":{"provider":"google"}}';
        adm text := '{"email":"ops@vvdntech.in","app_metadata":{"provider":"google"}}';
begin
  -- the project may already hold real data, so every count below is checked as a change from here
  select count(*) filter (where status in ('ISSUED', 'USED')), count(*) filter (where status = 'USED') into base_total, base_entered from public.tickets;
  select count(*) filter (where status = 'USED' and outside) into base_out from public.tickets;
  select count(*) into base_bins from public.tickets where used_at >= now() - interval '60 minutes';
  select count(*) into base_dups from public.scan_log where result = 'DUPLICATE' and ts >= now() - interval '60 minutes';
  insert into public.tickets (ticket_id, emp_id, name, dept, location) values
    ('T1', '1', 'A. Kumar', 'R&D', 'BLR'), ('T2', '2', 'B. Rao', 'HR', 'HYD'), ('T3', '3', 'C. Das', 'IT', 'BLR'), ('T4', '4', 'D. Sen', 'IT', 'BLR');
  update public.tickets set status = 'REVOKED' where ticket_id = 'T3';
  insert into public.admins values ('ops@vvdntech.in');

  -- not signed in / wrong domain / not created through Google: refused
  perform set_config('request.jwt.claims', '{}', true);
  begin perform public.checkin('T1', '1', 's0', 'G1', 'D1'); raise exception 'FAIL anon allowed'; exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims', '{"email":"x@gmail.com","app_metadata":{"provider":"google"}}', true);
  begin perform public.checkin('T1', '1', 's0', 'G1', 'D1'); raise exception 'FAIL wrong domain allowed'; exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims', '{"email":"x@vvdntech.com","app_metadata":{"provider":"email"},"user_metadata":{"email_verified":true}}', true);
  begin perform public.checkin('T1', '1', 's0', 'G1', 'D1'); raise exception 'FAIL email provider allowed'; exception when insufficient_privilege then null; end;

  perform set_config('request.jwt.claims', op, true);
  r := public.checkin('T1', '1', 's1', 'G1', 'D1');
  assert r->>'result' = 'OK' and r->>'name' = 'A. Kumar' and r->>'dept' = 'R&D' and r->>'location' = 'BLR' and r->>'emp_id' = '1', 'first scan OK with person details: ' || r::text;
  r := public.checkin('T1', '1', 's2', 'G2', 'D2');
  assert r->>'result' = 'DUPLICATE' and r->>'gate_id' = 'G1' and r ? 'used_at' and r->>'name' = 'A. Kumar', 'second scan DUPLICATE with owner: ' || r::text;
  r := public.checkin('T1', '1', 's1', 'G1', 'D1');
  assert r->>'result' = 'OK' and (r->>'replay')::boolean, 'same scan id replays OK: ' || r::text;
  assert public.checkin('T9', '9', 's3', 'G1', 'D1')->>'result' = 'NOT_FOUND', 'not found';
  assert public.checkin('T3', '3', 's4', 'G1', 'D1')->>'name' = 'C. Das', 'revoked still names the owner';
  assert public.checkin('T2', '99', 's5', 'G1', 'D1')->>'result' = 'BAD_SIG', 'emp mismatch';
  assert (select status from public.tickets where ticket_id = 'T2') = 'ISSUED', 'mismatch must not consume the ticket';

  -- offline flush: time is kept but clamped to [now-1d, now]
  r := public.checkin('T2', '2', 's6', 'G3', 'D3', now() - interval '10 minutes');
  assert r->>'result' = 'OFFLINE_OK', 'offline ok: ' || r::text;
  assert (select used_at from public.tickets where ticket_id = 'T2') < now() - interval '9 minutes', 'offline time kept';
  perform public.checkin('T4', '4', 's7', 'G3', 'D3', now() + interval '1 day');
  assert (select used_at from public.tickets where ticket_id = 'T4') <= now(), 'future time clamped';
  r := public.checkin('T1', '1', 's8', 'G4', 'D4', now() - interval '1 minute');
  assert r->>'result' = 'DUPLICATE', 'offline duplicate';
  assert (select offline_dup and first_gate = 'G1' from public.scan_log where scan_id = 's8'), 'offline dup logged with first gate';

  -- failures are logged once; successes are not
  assert (select count(*) from public.scan_log where result = 'DUPLICATE' and ts >= now() - interval '60 minutes') = base_dups + 2, 'dup log rows';
  assert not exists (select 1 from public.scan_log where scan_id in ('s1', 's6')), 'no log row for OK';

  perform public.log_event('s9', 'BAD_SIG', 'G1', 'D1', 'junk');
  begin perform public.log_event('s10', 'OK', 'G1', 'D1'); raise exception 'FAIL log_event accepted OK'; exception when invalid_parameter_value then null; end;
  perform public.heartbeat('D1', 'G1', 0, '3.0.0', 120, 10);
  perform public.heartbeat('D1', 'G1', 2, '3.0.0', 130, 11);
  assert (select queued_offline from public.devices where device_id = 'D1') = 2, 'heartbeat upsert';

  -- dashboard is admin only
  begin perform public.dashboard_snapshot(); raise exception 'FAIL operator read dashboard'; exception when insufficient_privilege then null; end;
  -- roster: one row per employee, paged, checksum matches what a phone would compute
  insert into public.tickets (ticket_id, emp_id, name, dept, location, issued_at)
    values ('T5', '3', 'C. Das', 'IT', 'BLR', now() + interval '1 second'); -- reissue of the revoked T3
  perform set_config('request.jwt.claims', op, true);
  info := public.roster_info();
  loop
    page := public.roster(after, 3);
    exit when jsonb_array_length(page) = 0;
    for i in 0 .. jsonb_array_length(page) - 1 loop
      txt := txt || case when rows_n > 0 then E'\n' else '' end
          || (page->i->>0) || E'\t' || (page->i->>1) || E'\t' || (page->i->>2) || E'\t' || (page->i->>3);
      rows_n := rows_n + 1;
    end loop;
    after := page->(jsonb_array_length(page) - 1)->>0;
  end loop;
  assert rows_n = (info->>'count')::int, 'roster paging returns every employee once: ' || rows_n || ' vs ' || info::text;
  assert encode(sha256(convert_to(txt, 'UTF8')), 'hex') = info->>'hash', 'roster checksum matches paged download';
  assert (select count(*) from jsonb_array_elements(public.roster('', 5000)) x where x->>0 = '3') = 1, 'one row per employee after reissue';
  perform set_config('request.jwt.claims', '{"email":"x@gmail.com","app_metadata":{"provider":"google"}}', true);
  begin perform public.roster(); raise exception 'FAIL outsider read roster'; exception when insufficient_privilege then null; end;

  perform set_config('request.jwt.claims', adm, true);
  r := public.dashboard_snapshot();
  assert (r->>'total')::int = base_total + 3 + 1 and (r->>'entered')::int = base_entered + 3, 'snapshot counts: ' || r::text;
  assert jsonb_array_length(r->'devices') >= 1 and jsonb_array_length(r->'logs') >= 3, 'snapshot lists';
  assert (select sum((x->>'n')::int) from jsonb_array_elements(r->'ok') x) = base_bins + 3, 'snapshot bins';

  -- temporary exit / re-entry (T6 starts ISSUED, never entered)
  insert into public.tickets (ticket_id, emp_id, name) values ('T6', '6', 'F. Roy');
  perform set_config('request.jwt.claims', op, true);
  r := public.checkin('T6', '6', 'o0', 'G1', 'D1', null, 'out');
  assert r->>'result' = 'NOT_INSIDE' and r->>'reason' = 'NEVER_ENTERED', 'exit before entry refused: ' || r::text;
  r := public.checkin('T6', '6', 'o1', 'G1', 'D1');
  assert r->>'result' = 'OK' and r->>'dir' = 'in', 'first entry: ' || r::text;
  r := public.checkin('T6', '6', 'o2', 'G1', 'D1');
  assert r->>'result' = 'DUPLICATE', 'second entry while inside is a duplicate: ' || r::text;
  r := public.checkin('T6', '6', 'o3', 'G2', 'D2', null, 'out');
  assert r->>'result' = 'OK' and r->>'dir' = 'out', 'exit: ' || r::text;
  r := public.checkin('T6', '6', 'o3', 'G2', 'D2', null, 'out');
  assert (r->>'replay')::boolean and r->>'dir' = 'out', 'exit replay is idempotent: ' || r::text;
  r := public.checkin('T6', '6', 'o4', 'G2', 'D2', null, 'out');
  assert r->>'result' = 'NOT_INSIDE' and r->>'reason' = 'ALREADY_OUT', 'second exit refused: ' || r::text;
  perform set_config('request.jwt.claims', adm, true);
  assert (public.dashboard_snapshot()->>'inside')::int = (public.dashboard_snapshot()->>'entered')::int - base_out - 1, 'inside excludes guests who are out';
  assert (select (x->>7)::boolean from jsonb_array_elements(public.participants('', 5000)) x where x->>0 = '6'), 'participants shows outside';
  perform set_config('request.jwt.claims', op, true);
  r := public.checkin('T6', '6', 'o5', 'G1', 'D1');
  assert r->>'result' = 'OK' and (r->>'reentry')::boolean, 're-entry: ' || r::text;
  r := public.checkin('T6', '6', 'o6', 'G1', 'D1');
  assert r->>'result' = 'DUPLICATE', 'inside again, a repeat is a duplicate: ' || r::text;
  assert (select reentries from public.tickets where ticket_id = 'T6') = 1, 'reentries counted';

  -- contacts, stored QR, email queue
  perform set_config('request.jwt.claims', adm, true);
  r := public.admin_issue_tickets('[{"emp_id":"7","name":"G. Nair","ticket_id":"T7","email":" G.Nair@Example.com ","phone":"+91 98765-43210"},
                                    {"emp_id":"8","name":"H. Pal","ticket_id":"T8","email":"not-an-email","phone":"123"}]'::jsonb);
  assert (select email = 'g.nair@example.com' and phone = '919876543210' from public.tickets where ticket_id = 'T7'), 'contact normalised';
  assert (select email is null and phone is null from public.tickets where ticket_id = 'T8'), 'bad contact dropped';
  assert public.admin_store_qr('[{"ticket_id":"T7","qr":"EV|T7|7|sig"},{"ticket_id":"T8","qr":"EV|T8|999|sig"}]'::jsonb) = 1, 'qr stored only when it matches the ticket';
  perform public.admin_issue_tickets('[{"emp_id":"8","name":"H. Pal","ticket_id":"X","email":"h@example.com","phone":"919000000001"}]'::jsonb);
  assert (select email = 'h@example.com' and phone = '919000000001' and ticket_id = 'T8' from public.tickets where emp_id = '8' and status = 'ISSUED'), 're-upload fills contacts, keeps the ticket';
  perform public.admin_store_qr('[{"ticket_id":"T8","qr":"EV|T8|8|sig"}]'::jsonb);
  r := public.admin_contact_stats();
  assert (r->>'eligible')::int >= 2 and (r->>'with_phone')::int >= 2, 'contact stats: ' || r::text;
  assert public.admin_request_invites() >= 2, 'invites queued';
  assert (select count(*) from public.tickets where ticket_id in ('T7', 'T8') and invite_requested_at is not null) = 2, 'both queued';
  assert public.admin_cancel_invites() >= 2, 'cancel counts';
  assert (select count(*) from public.tickets where invite_requested_at is not null) = 0, 'queue cancelled';
  perform set_config('request.jwt.claims', op, true);
  begin perform public.admin_request_invites(); raise exception 'FAIL operator queued invites'; exception when insufficient_privilege then null; end;
  begin perform public.admin_store_qr('[]'::jsonb); raise exception 'FAIL operator stored qr'; exception when insufficient_privilege then null; end;

  -- WhatsApp bot
  r := public.bot_handle('919876543210', 'm0', 'hi');
  assert r->>'action' = 'disabled', 'bot is off by default: ' || r::text;
  perform set_config('request.jwt.claims', adm, true);
  perform public.admin_set_bot(true, 'Party', '10 Dec', 'Venue X, 6pm', 'Call 123');
  assert (public.admin_get_bot()->>'enabled')::boolean, 'bot enabled';
  assert public.bot_handle('919876543210', 'm1', 'Hi there')->>'action' = 'pass', 'registered number gets the pass';
  assert (public.bot_handle('919876543210', 'm1', 'Hi there'))->>'action' = 'duplicate', 'redelivered message ignored';
  r := public.bot_handle('+91 98765 43210', 'm2', ' pass ');
  assert r->>'action' = 'pass' and r->>'qr' = 'EV|T7|7|sig' and r->>'name' = 'G. Nair' and r->>'event_name' = 'Party', 'pass payload: ' || r::text;
  assert public.bot_handle('919876543210', 'm3', 'INFO')->>'action' = 'info', 'info';
  assert public.bot_handle('919876543210', 'm4', 'help')->>'help_text' = 'Call 123', 'help';
  assert public.bot_handle('911111111111', 'm5', 'hi')->>'action' = 'unregistered', 'unknown number';
  assert public.bot_handle('911111111111', 'm6', 'HELP')->>'action' = 'help', 'help works for anyone';
  assert public.bot_handle('919876543210', 'm7', 'x')->>'action' = 'pass' and public.bot_handle('919876543210', 'm8', 'x')->>'action' = 'pass', 'more passes';
  assert public.bot_handle('919876543210', 'm8b', 'x')->>'action' = 'pass', 'fifth pass in the hour is still allowed';
  assert public.bot_handle('919876543210', 'm9', 'x')->>'action' = 'rate_limited', 'limit of 5 per hour';
  perform public.bot_mark('919876543210', true);
  assert (select whatsapp_sent_on is not null from public.tickets where ticket_id = 'T7'), 'whatsapp delivery recorded';
  assert public.admin_request_invites() >= 1, 'queue again';
  assert (select invite_requested_at is null from public.tickets where ticket_id = 'T7'), 'already fetched on WhatsApp: not emailed';
  insert into public.tickets (ticket_id, emp_id, name, phone) values ('T9', '9', 'I. Roy', '919000000001');
  assert public.bot_handle('919000000001', 'm10', 'hi')->>'action' = 'ambiguous', 'one number, two employees';
  assert (public.admin_get_bot()->>'passes_sent')::int >= 1 and (public.admin_get_bot()->>'unregistered')::int >= 1, 'bot counters';
  execute 'set local role authenticated';
  begin perform public.bot_handle('919876543210', null, 'hi'); raise exception 'FAIL signed-in user called the bot'; exception when insufficient_privilege then null; end;
  execute 'reset role';
  raise notice 'ALL SQL TESTS PASSED';
end $$;
rollback;
