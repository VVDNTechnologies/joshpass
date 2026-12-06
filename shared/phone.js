'use strict';
// Phone numbers are stored as digits only, with the country code and no "+" (the form WhatsApp uses: 919876543210).
// The admin page (web/admin/ticketcrypto.js) has a copy of this function; test/admin.test.js keeps them identical.
/** "+91 98765-43210" / "098765 43210" / "9876543210" -> "919876543210". '' when it does not look like a phone number. */
function normalizePhone(raw, defaultCc = '91') {
  const s = String(raw == null ? '' : raw).trim();
  let d = s.replace(/\D/g, '');
  if (!d) return '';
  if (!s.startsWith('+')) {
    if (d.startsWith('00')) d = d.slice(2);                          // 0091 98765 43210
    else if (d.length === 11 && d.startsWith('0')) d = defaultCc + d.slice(1); // 098765 43210
    else if (d.length === 10) d = defaultCc + d;                     // national number
  }
  return /^[0-9]{8,15}$/.test(d) ? d : '';
}
module.exports = { normalizePhone };
