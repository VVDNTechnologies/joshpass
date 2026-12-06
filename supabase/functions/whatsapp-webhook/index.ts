// WhatsApp bot: a guest messages the event number and receives their QR pass.
// All decisions are made in the database (bot_handle in supabase/schema.sql); this function only talks to WhatsApp.
// It never holds the private key: the signed QR text was stored by the admin page.
// Deploy:  supabase functions deploy whatsapp-webhook --no-verify-jwt        (Meta calls it without a Supabase login)
// Secrets: supabase secrets set WHATSAPP_TOKEN=... WHATSAPP_PHONE_NUMBER_ID=... WHATSAPP_VERIFY_TOKEN=... WHATSAPP_APP_SECRET=...
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided to Edge Functions automatically.
import { createClient } from 'npm:@supabase/supabase-js@2';
import QRCode from 'npm:qrcode@1.5.4';
import { buildReply, extractMessages, verifySignature } from './wa.mjs';

const GRAPH = 'https://graph.facebook.com/v21.0';
const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });

async function graph(path: string, init: RequestInit): Promise<any> {
  const res = await fetch(`${GRAPH}/${env('WHATSAPP_PHONE_NUMBER_ID')}/${path}`, {
    ...init, headers: { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}`, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`WhatsApp ${path} ${res.status}: ${JSON.stringify(body?.error ?? body)}`);
  return body;
}
const send = (to: string, message: Record<string, unknown>) =>
  graph('messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', to, ...message }) });

async function sendQrImage(to: string, qr: string, caption: string) {
  const png = await QRCode.toBuffer(qr, { errorCorrectionLevel: 'M', margin: 2, width: 640 });
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'image/png');
  form.append('file', new Blob([png], { type: 'image/png' }), 'pass.png');
  const media = await graph('media', { method: 'POST', body: form });
  await send(to, { type: 'image', image: { id: media.id, caption } });
}

async function handle(m: { from: string; id: string; text: string }) {
  const { data, error } = await db.rpc('bot_handle', { p_phone: m.from, p_msg_id: m.id, p_text: m.text });
  if (error) throw new Error(`bot_handle: ${error.message}`);
  const reply = buildReply(data);
  if (!reply) return;
  if (reply.type === 'text') return void (await send(m.from, { type: 'text', text: { body: reply.body } }));
  try {
    await sendQrImage(m.from, reply.qr, reply.caption);
    await db.rpc('bot_mark', { p_phone: m.from, p_sent: true });
  } catch (e) {
    await db.rpc('bot_mark', { p_phone: m.from, p_sent: false });
    throw e;
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === 'GET') { // Meta's one-time webhook verification
    const ok = url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === env('WHATSAPP_VERIFY_TOKEN');
    return ok ? new Response(url.searchParams.get('hub.challenge') ?? '', { status: 200 }) : new Response('forbidden', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const raw = await req.text();
  if (!(await verifySignature(env('WHATSAPP_APP_SECRET'), raw, req.headers.get('x-hub-signature-256')))) return new Response('bad signature', { status: 401 });
  let payload;
  try { payload = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }
  for (const m of extractMessages(payload)) {
    try { await handle(m); } catch (e) { console.error(`message ${m.id}:`, (e as Error).message); } // always answer 200: Meta would retry forever
  }
  return new Response('ok', { status: 200 });
});
