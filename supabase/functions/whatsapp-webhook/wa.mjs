// Pure helpers for the WhatsApp webhook (no Deno or Node APIs besides WebCrypto), so they can be unit-tested in Node.

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Meta signs every webhook call: X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(app secret, raw body). */
export async function verifySignature(appSecret, rawBody, header) {
  if (!appSecret || !header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
  const got = header.slice(7).toLowerCase();
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i); // constant time
  return diff === 0;
}

/** Webhook JSON -> [{ from, id, text }] for incoming messages (delivery receipts are skipped; non-text messages have text ''). */
export function extractMessages(payload) {
  const out = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const m of change?.value?.messages ?? []) {
        if (!m?.from || !m?.id) continue;
        out.push({ from: String(m.from), id: String(m.id), text: m.type === 'text' ? String(m.text?.body ?? '') : '' });
      }
    }
  }
  return out;
}

const withHelp = (msg, h) => (h ? `${msg}\n\n${h}` : msg);

/** bot_handle() result -> what to send: null (nothing), { type: 'text', body } or { type: 'image', qr, caption }. */
export function buildReply(r) {
  const first = String(r.name || '').split(' ')[0];
  const ev = [r.event_name, r.event_date].filter(Boolean).join(' · ');
  switch (r.action) {
    case 'duplicate': return null;
    case 'pass': return { type: 'image', qr: r.qr, caption:
      `Hi ${first || 'there'}! Here is your pass${r.event_name ? ` for ${r.event_name}` : ''}${r.event_date ? ` on ${r.event_date}` : ''}.\n\n` +
      `${r.name} · Emp ID ${r.emp_id}\nShow this QR code at the entry desk. One entry only - please don't share it.\n\nReply INFO for event details or HELP for assistance.` };
    case 'info': return { type: 'text', body: `${ev || 'Event details'}\n\n${r.info_text || 'Details will be shared soon.'}` };
    case 'help': return { type: 'text', body: r.help_text || 'Please contact the event help desk.' };
    case 'unregistered': return { type: 'text', body: withHelp("Sorry, this number isn't on the guest list.", r.help_text || 'Please contact the event help desk.') };
    case 'ambiguous': return { type: 'text', body: withHelp("More than one guest is registered with this number, so we can't send a pass here.", r.help_text || 'Please contact the event help desk.') };
    case 'no_pass': return { type: 'text', body: withHelp(`Hi ${first || 'there'}, your pass isn't ready yet. Please try again later.`, r.help_text) };
    case 'rate_limited': return { type: 'text', body: 'You have asked for your pass several times in the last hour. Please try again later, or reply HELP.' };
    case 'disabled': return { type: 'text', body: "Passes aren't available through this chat right now. Please contact the event help desk." };
    default: return { type: 'text', body: 'Sorry, something went wrong. Please reply HELP.' };
  }
}
