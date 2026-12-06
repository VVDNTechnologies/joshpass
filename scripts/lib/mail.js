'use strict';
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const { encode } = require('../../shared/ticket');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function smtpStatus() {
  const e = process.env;
  const ok = !!(e.SMTP_HOST && e.MAIL_FROM);
  return { configured: ok, from: ok ? e.MAIL_FROM : '', host: e.SMTP_HOST || '' };
}

let transport;
function getTransport() {
  const e = process.env;
  if (!e.SMTP_HOST || !e.MAIL_FROM) throw new Error('SMTP not configured: set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM in .env');
  if (!transport) {
    const port = Number(e.SMTP_PORT || 587);
    transport = nodemailer.createTransport({
      host: e.SMTP_HOST, port,
      secure: e.SMTP_SECURE ? e.SMTP_SECURE === 'true' : port === 465,
      auth: e.SMTP_USER ? { user: e.SMTP_USER, pass: e.SMTP_PASS || '' } : undefined,
    });
  }
  return transport;
}

// {name} {emp_id} {event} {date} placeholders (HTML-escaped when used in the HTML body)
const fill = (tpl, vars, escape) => String(tpl).replace(/\{(name|emp_id|event|date)\}/g, (_, k) => (escape ? esc(vars[k]) : vars[k]));

/** Sends one ticket. `to` overrides the recipient (test mode). */
async function sendTicket(cfg, t, { subject, message, to }) {
  const qr = t.qr || encode(cfg.privateKey, cfg.event, t.ticket_id, t.emp_id); // stored QR text needs no private key
  const png = await QRCode.toBuffer(qr, { errorCorrectionLevel: 'M', margin: 2, width: 480 });
  const vars = { name: t.name, emp_id: t.emp_id, event: cfg.eventName, date: cfg.eventDate };
  const paras = fill(message, vars, true).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
  const html = `<div style="font:15px/1.5 system-ui,Arial,sans-serif;color:#222;max-width:480px">${paras}
<p style="text-align:center"><img src="cid:ticketqr" width="240" height="240" alt="Entry QR code"></p>
<p style="text-align:center;margin:0"><b>${esc(t.name)}</b> · Emp ID ${esc(t.emp_id)}<br>${esc(t.dept)}${t.location ? ' · ' + esc(t.location) : ''}</p>
<p style="color:#666;font-size:12px;text-align:center">One entry only · do not share this code</p></div>`;
  const text = `${fill(message, vars, false)}\n\nYour QR code is attached (${cfg.event}-${t.emp_id}.png). One entry only - do not share.`;
  return getTransport().sendMail({
    from: process.env.MAIL_FROM, to: to || t.email,
    subject: fill(subject, vars, false), text, html,
    attachments: [{ filename: `${cfg.event}-${t.emp_id}.png`, content: png, cid: 'ticketqr' }],
  });
}

module.exports = { smtpStatus, sendTicket };
