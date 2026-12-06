'use strict';
const QRCode = require('qrcode');
const { encode } = require('../../shared/ticket');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// The ~110 char Ed25519-signed payload is about QR version 7 at level M; printed at 40 mm.
async function qrSvg(text) {
  return QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
}

/** tickets: [{ticket_id, emp_id, name, dept, location}] -> printable HTML (Ctrl+P -> PDF, 8 per A4 page) */
async function renderCards(cfg, tickets) {
  const cards = [];
  for (const t of tickets) {
    const svg = await qrSvg(encode(cfg.privateKey, cfg.event, t.ticket_id, t.emp_id));
    cards.push(`<div class="card"><div class="qr">${svg}</div><div class="meta">
      <div class="ev">${esc(cfg.eventName)}</div><div class="nm">${esc(t.name)}</div>
      <div>Emp ID: <b>${esc(t.emp_id)}</b></div><div>${esc(t.dept)}${t.location ? ' · ' + esc(t.location) : ''}</div>
      <div class="dt">${esc(cfg.eventDate)}</div><div class="one">One entry · do not share</div></div></div>`);
  }
  return `<!doctype html><meta charset="utf-8"><title>${esc(cfg.eventName)} tickets</title>
<style>
@page{size:A4;margin:10mm}body{font:12px/1.4 system-ui,sans-serif;margin:0}
.sheet{display:grid;grid-template-columns:1fr 1fr;gap:6mm}
.card{display:flex;gap:4mm;align-items:center;border:1px dashed #888;padding:4mm;height:60mm;box-sizing:border-box;break-inside:avoid}
.qr{width:40mm;height:40mm;flex:none}.qr svg{width:100%;height:100%}
.ev{font-weight:700;font-size:13px}.nm{font-size:16px;font-weight:700;margin:2mm 0}.dt{margin-top:2mm}.one{margin-top:2mm;color:#666;font-size:10px}
</style><div class="sheet">${cards.join('\n')}</div>`;
}

module.exports = { renderCards };
