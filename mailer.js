/* SIAP NPAE — pengiriman email notifikasi lewat SMTP kantor.
   Setiap notifikasi Inbox (koleksi "mail") dimasukkan ke antrean outbox di SQLite,
   lalu dikirim di belakang layar dengan percobaan ulang otomatis bila SMTP gagal. */
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

const MAX_ATTEMPTS = 8;                                   // ±1 hari dengan jeda bertingkat
const BACKOFF_MIN = [1, 2, 5, 15, 30, 60, 180, 360];      // menit sebelum percobaan berikutnya
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

function mailConfig(env = process.env) {
  return {
    enabled: env.MAIL_ENABLED === 'true' && !!env.SMTP_HOST,
    host: env.SMTP_HOST || '',
    port: +(env.SMTP_PORT || 25),
    secure: env.SMTP_SECURE === 'true',                    // true = SMTPS port 465; false = STARTTLS
    requireTLS: env.SMTP_REQUIRE_TLS !== undefined ? env.SMTP_REQUIRE_TLS === 'true' : +(env.SMTP_PORT || 25) === 587, // wajibkan STARTTLS (Office 365)
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    tlsRejectUnauthorized: env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false',
    from: (env.MAIL_FROM || 'SIAP NPAE <siap-noreply@lintasarta.co.id>').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
    replyTo: env.MAIL_REPLY_TO || '',
    appUrl: (env.APP_URL || '').replace(/\/+$/, ''),
    subjectPrefix: env.MAIL_SUBJECT_PREFIX === undefined ? '[SIAP NPAE]' : env.MAIL_SUBJECT_PREFIX,
    intervalSec: +(env.MAIL_INTERVAL_SEC || 20),
    // Penerima tetap per jenis notifikasi. Kosongkan untuk mematikan.
    fixedTo: { 'aoh-new': splitEmails(env.MAIL_AOH_NEW_TO !== undefined ? env.MAIL_AOH_NEW_TO : 'NPAE-Pusat@lintasarta.co.id') },
  };
}

const splitEmails = v => String(v || '').split(/[;,\s]+/).map(s => s.trim()).filter(s => EMAIL_RE.test(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function renderHtml(mail, cfg) {
  const body = esc(mail.body || '').replace(/\n/g, '<br>');
  const acts = mail.actions ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:20px 0 6px"><tr>
<td style="padding-right:10px"><a href="${esc(mail.actions.approve)}" style="background:#2e9d57;color:#fff;text-decoration:none;padding:11px 22px;border-radius:6px;font-weight:bold;display:inline-block">✔ Setujui</a></td>
<td><a href="${esc(mail.actions.reject)}" style="background:#c94040;color:#fff;text-decoration:none;padding:11px 22px;border-radius:6px;font-weight:bold;display:inline-block">✖ Tolak</a></td></tr></table>
<p style="font-size:12px;color:#5b6b7d;margin:0">Tombol berlaku ${mail.actions.hours} jam dan hanya untuk Anda. Setelah diklik, konfirmasi sekali lagi di halaman SIAP NPAE.</p>` : '';
  const btn = cfg.appUrl ? `<p style="margin:22px 0 4px"><a href="${esc(cfg.appUrl)}" style="background:#1565c0;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:bold;display:inline-block">Buka SIAP NPAE</a></p>` : '';
  return `<!doctype html><html><body style="margin:0;background:#f4f7fb;font-family:Segoe UI,Arial,sans-serif;color:#1d2b3a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7fb;padding:24px 0"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #d5dde7">
<tr><td style="background:#0b2a55;color:#fff;padding:16px 24px;border-bottom:4px solid #f28c28"><b style="font-size:18px">SIAP NPAE</b><br><span style="font-size:12px;opacity:.85">Sistem Informasi Absensi &amp; Pekerjaan · Service Provisioning</span></td></tr>
<tr><td style="padding:22px 24px;font-size:14px;line-height:1.6">
<div style="font-size:16px;font-weight:bold;color:#0b2a55;margin-bottom:10px">${esc(mail.subject)}</div>
${body}${acts}${btn}
${mail.attachName ? `<p style="font-size:12px;color:#5b6b7d;margin-top:16px">Lampiran: ${esc(mail.attachName)}</p>` : ''}
</td></tr>
<tr><td style="padding:12px 24px;background:#f4f7fb;font-size:11px;color:#5b6b7d">Dikirim otomatis oleh SIAP NPAE${mail.from ? ` atas aksi ${esc(mail.from)}` : ''}. Jangan membalas email ini. Notifikasi yang sama juga ada di menu Inbox aplikasi.</td></tr>
</table></td></tr></table></body></html>`;
}

function createMailer({ db, getDoc, uploadDir, env = process.env, log = console, actionLinks = null }) {
  const cfg = mailConfig(env);
  db.exec(`CREATE TABLE IF NOT EXISTS mail_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mail_id TEXT NOT NULL, recipients TEXT NOT NULL, subject TEXT NOT NULL,
    body TEXT, sender TEXT, attach_id TEXT, attach_name TEXT, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER)`);
  db.exec('CREATE INDEX IF NOT EXISTS mail_outbox_due ON mail_outbox(status, next_at)');
  try { db.exec('ALTER TABLE mail_outbox ADD COLUMN action_json TEXT'); } catch (e) { /* kolom sudah ada */ }
  const q = {
    add: db.prepare('INSERT INTO mail_outbox(mail_id,recipients,subject,body,sender,attach_id,attach_name,next_at,created_at,action_json) VALUES(?,?,?,?,?,?,?,?,?,?)'),
    due: db.prepare("SELECT * FROM mail_outbox WHERE status='pending' AND next_at<=? ORDER BY id LIMIT 20"),
    ok: db.prepare("UPDATE mail_outbox SET status='sent', attempts=attempts+1, sent_at=?, last_error=NULL WHERE id=? AND status='pending'"),
    fail: db.prepare('UPDATE mail_outbox SET status=?, attempts=?, next_at=?, last_error=? WHERE id=?'),
    stats: db.prepare('SELECT status, COUNT(*) n FROM mail_outbox GROUP BY status'),
    lastErr: db.prepare("SELECT last_error, created_at FROM mail_outbox WHERE last_error IS NOT NULL ORDER BY id DESC LIMIT 1"),
  };
  let transport = null;
  if (cfg.enabled) {
    transport = nodemailer.createTransport({
      host: cfg.host, port: cfg.port, secure: cfg.secure, requireTLS: !cfg.secure && cfg.requireTLS,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
      tls: { rejectUnauthorized: cfg.tlsRejectUnauthorized, minVersion: 'TLSv1.2' },
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    });
    log.log(`Email notifikasi AKTIF via ${cfg.host}:${cfg.port} sebagai ${cfg.from}`);
  } else {
    log.log('Email notifikasi NONAKTIF (isi MAIL_ENABLED=true dan SMTP_HOST di .env untuk mengaktifkan). Notifikasi tetap masuk Inbox aplikasi.');
  }

  /* Dipanggil setiap ada dokumen baru di koleksi "mail". */
  function enqueue(mailId, mail) {
    if (!cfg.enabled || !mail || !Array.isArray(mail.to) || !mail.to.length) return 0;
    const subject = String(mail.subject || 'Notifikasi SIAP NPAE').slice(0, 300);
    const att = mail.attachFile && typeof mail.attachFile === 'object' && /^[a-z0-9]{8,40}$/.test(String(mail.attachFile.id || '')) ? mail.attachFile : null;
    const fixed = (cfg.fixedTo[String(mail.kind || '')] || []).map(a => 'email:' + a);
    const add = (rcpt, action) => q.add.run(mailId, JSON.stringify(rcpt.slice(0, 200)), subject, String(mail.body || '').slice(0, 20000),
      String(mail.from || ''), att ? att.id : null, att ? String(att.name || 'lampiran.pdf').slice(0, 200) : null, Date.now(), Date.now(), action ? JSON.stringify(action) : null);
    const ids = [...new Set(mail.to.map(String))];
    const action = actionLinks && mail.action && typeof mail.action === 'object' && ['request', 'realisasi'].includes(mail.action.type) && typeof mail.action.id === 'string' ? { type: mail.action.type, id: mail.action.id } : null;
    if (action) { // tombol Setujui/Tolak bersifat pribadi: satu email per penerima
      if (fixed.length) add(fixed, null);
      for (const id of ids) add([id], action);
    } else add([...new Set([...fixed, ...ids])], null);
    setImmediate(tick);
    return 1;
  }

  function resolveAddresses(ids) {
    const out = [];
    for (const id of ids) {
      if (id.startsWith('email:')) { const a = id.slice(6); if (EMAIL_RE.test(a) && !out.some(o => (o.address || o) === a)) out.push(a); continue; }
      const e = getDoc('employees', id); const a = e && String(e.email || '').trim(); if (a && EMAIL_RE.test(a)) out.push(e.nama ? { name: e.nama, address: a } : a); }
    return out;
  }

  async function sendRow(row) {
    const to = resolveAddresses(JSON.parse(row.recipients));
    if (!to.length) { q.fail.run('skipped', row.attempts, row.next_at, 'Penerima belum punya email di Data Karyawan', row.id); return; }
    const attachments = [];
    if (row.attach_id) {
      const f = path.join(uploadDir, row.attach_id);
      let meta = null; try { meta = JSON.parse(fs.readFileSync(f + '.json', 'utf8')); } catch (e) { /* lampiran sudah dihapus */ }
      if (meta && meta.type === 'application/pdf' && fs.existsSync(f)) attachments.push({ filename: row.attach_name || 'lampiran.pdf', path: f, contentType: 'application/pdf' });
    }
    const mail = { subject: row.subject, body: row.body, from: row.sender, attachName: attachments.length ? row.attach_name : '' };
    if (row.action_json && actionLinks) { const ids = JSON.parse(row.recipients); mail.actions = actionLinks(JSON.parse(row.action_json), ids[0]); }
    const subject = cfg.subjectPrefix && !row.subject.startsWith(cfg.subjectPrefix) ? `${cfg.subjectPrefix} ${row.subject}` : row.subject;
    const text = `${row.body || ''}${mail.actions ? `\n\nSetujui: ${mail.actions.approve}\nTolak: ${mail.actions.reject}` : ''}${cfg.appUrl ? `\n\nBuka SIAP NPAE: ${cfg.appUrl}` : ''}\n\n-- \nDikirim otomatis oleh SIAP NPAE. Jangan membalas email ini.`;
    await transport.sendMail({ from: cfg.from, to, replyTo: cfg.replyTo || undefined, subject, text, html: renderHtml(mail, cfg), attachments,
      headers: { 'X-SIAP-Mail-Id': row.mail_id, 'Auto-Submitted': 'auto-generated' } });
  }

  let busy = false;
  async function tick() {
    if (!transport || busy) return; busy = true;
    try {
      for (const row of q.due.all(Date.now())) {
        try { await sendRow(row); q.ok.run(Date.now(), row.id); /* baris "skipped" tidak ikut berubah */ }
        catch (e) {
          const attempts = row.attempts + 1; const msg = String(e && (e.response || e.message) || e).slice(0, 500);
          const giveUp = attempts >= MAX_ATTEMPTS || (e && e.responseCode >= 550 && e.responseCode < 560);
          q.fail.run(giveUp ? 'failed' : 'pending', attempts, Date.now() + BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)] * 60000, msg, row.id);
          log.warn(`Email "${row.subject}" gagal (percobaan ${attempts}${giveUp ? ', berhenti' : ''}): ${msg}`);
        }
      }
    } finally { busy = false; }
  }

  const timer = cfg.enabled ? setInterval(tick, Math.max(5, cfg.intervalSec) * 1000) : null;
  if (timer && timer.unref) timer.unref();

  function status() {
    const counts = Object.fromEntries(q.stats.all().map(r => [r.status, r.n]));
    const le = q.lastErr.get();
    return { enabled: cfg.enabled, host: cfg.enabled ? `${cfg.host}:${cfg.port}` : null, from: cfg.enabled ? cfg.from : null, counts, lastError: le ? le.last_error : null };
  }
  async function verify() { if (!transport) throw new Error('Email nonaktif'); await transport.verify(); return true; }
  async function sendTest(address) {
    if (!transport) throw new Error('Email nonaktif: isi MAIL_ENABLED=true dan SMTP_HOST di .env');
    if (!EMAIL_RE.test(address)) throw new Error('Alamat email tidak valid');
    const mail = { subject: 'Uji kirim email SIAP NPAE', body: 'Jika email ini diterima, konfigurasi SMTP SIAP NPAE sudah benar.', from: 'Sistem' };
    return transport.sendMail({ from: cfg.from, to: address, subject: `${cfg.subjectPrefix} ${mail.subject}`.trim(), text: mail.body, html: renderHtml(mail, cfg) });
  }
  function envelope(mail) {
    const to = (cfg.fixedTo[String(mail.kind || '')] || []).map(a => ({ nama: a.split('@')[0].replace(/[._-]+/g, ' '), email: a })), skip = [];
    for (const id of (Array.isArray(mail.to) ? mail.to : []).map(String)) { const e = getDoc('employees', id); if (!e) continue; const a = String(e.email || '').trim(); if (a && EMAIL_RE.test(a)) to.push({ nama: e.nama, email: a }); else skip.push(e.nama); }
    const prev = mail.email && typeof mail.email === 'object' ? mail.email : {};
    return { from: cfg.from, to, skip, attachName: mail.attachFile ? String(mail.attachFile.name || '') : String(prev.attachName || ''), mode: cfg.enabled ? 'server' : 'nonaktif', ts: Date.now() };
  }
  return { enqueue, tick, status, verify, sendTest, envelope, cfg };
}

module.exports = { createMailer, mailConfig, renderHtml };
