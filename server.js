'use strict';
/**
 * SIAP NPAE — server self-hosted.
 * - Login lewat LDAP / Active Directory (bind akun layanan → cari user → bind sebagai user).
 * - Role diambil dari keanggotaan grup LDAP (NPAE, Head NOP, Requester AOH).
 * - Data disimpan di SQLite (satu tabel dokumen JSON), API meniru penyimpanan dokumen yang dipakai frontend.
 * - Akses requester dibatasi di sisi server (hanya AOH, inbox miliknya, dan data karyawan tanpa field sensitif).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');
const { Client } = require('ldapts');
const { createMailer } = require('./mailer');
const { createActions } = require('./actions');
const { realisasiPdf } = require('./pdf-realisasi');

/* ---------------- Konfigurasi (.env) ---------------- */
loadDotEnv(path.join(__dirname, '.env'));
const CFG = {
  port: +(process.env.PORT || 8080),
  dbFile: process.env.DB_FILE || path.join(__dirname, 'data', 'npae.db'),
  secret: process.env.SESSION_SECRET || '',
  sessionHours: +(process.env.SESSION_HOURS || 12),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  authMode: process.env.AUTH_MODE || 'none', // none (pilih nama, tanpa password) | ldap | dev
  ldap: {
    url: process.env.LDAP_URL || '',
    bindDn: process.env.LDAP_BIND_DN || '',
    bindPassword: process.env.LDAP_BIND_PASSWORD || '',
    baseDn: process.env.LDAP_BASE_DN || '',
    userFilter: process.env.LDAP_USER_FILTER || '(sAMAccountName={{username}})',
    attrUsername: process.env.LDAP_ATTR_USERNAME || 'sAMAccountName',
    attrName: process.env.LDAP_ATTR_NAME || 'displayName',
    attrNik: process.env.LDAP_ATTR_NIK || '',
    attrTitle: process.env.LDAP_ATTR_TITLE || 'title',
    groupHead: splitList(process.env.LDAP_GROUP_HEAD),
    groupNpae: splitList(process.env.LDAP_GROUP_NPAE),
    groupRequester: splitList(process.env.LDAP_GROUP_REQUESTER),
    tlsRejectUnauthorized: process.env.LDAP_TLS_REJECT_UNAUTHORIZED !== 'false',
    caFile: process.env.LDAP_CA_FILE || '',
    timeoutMs: +(process.env.LDAP_TIMEOUT_MS || 8000),
  },
  devUsers: process.env.DEV_USERS || '',
  // Sub-path bila aplikasi dipasang di belakang reverse proxy, mis. https://host/siap-npae/ -> /siap-npae
  basePath: basePathOf(process.env.BASE_PATH !== undefined ? process.env.BASE_PATH : process.env.APP_URL), // "user:password:role:Nama Lengkap:NIK;..."
};
if (!CFG.secret || CFG.secret.length < 24) {
  // Tanpa SESSION_SECRET: buat otomatis sekali dan simpan di samping database agar sesi tetap berlaku setelah restart.
  const f = path.join(path.dirname(CFG.dbFile), '.session-secret');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  try { CFG.secret = fs.readFileSync(f, 'utf8').trim(); } catch (e) { /* belum ada */ }
  if (!CFG.secret || CFG.secret.length < 24) { CFG.secret = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, CFG.secret, { mode: 0o600 }); }
}
if (!['none', 'ldap', 'dev'].includes(CFG.authMode)) { console.error('AUTH_MODE harus none, ldap, atau dev.'); process.exit(1); }
if (CFG.authMode === 'ldap' && (!CFG.ldap.url || !CFG.ldap.baseDn)) {
  console.error('LDAP_URL dan LDAP_BASE_DN wajib diisi (atau AUTH_MODE=dev untuk uji coba).');
  process.exit(1);
}

/* ---------------- Database ---------------- */
fs.mkdirSync(path.dirname(CFG.dbFile), { recursive: true });
const db = new Database(CFG.dbFile);
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS docs (
  coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (coll, id));
  CREATE INDEX IF NOT EXISTS docs_coll ON docs(coll);`);
const stmt = {
  get: db.prepare('SELECT data FROM docs WHERE coll=? AND id=?'),
  set: db.prepare('INSERT INTO docs(coll,id,data,updated_at) VALUES(?,?,?,?) ON CONFLICT(coll,id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at'),
  del: db.prepare('DELETE FROM docs WHERE coll=? AND id=?'),
  list: db.prepare('SELECT id, data FROM docs WHERE coll=?'),
};
const getDoc = (coll, id) => { const r = stmt.get.get(coll, id); return r ? JSON.parse(r.data) : null; };
const setDoc = (coll, id, data) => stmt.set.run(coll, id, JSON.stringify(data), Date.now());
const listDocs = coll => stmt.list.all(coll).map(r => ({ id: r.id, ...JSON.parse(r.data) }));
// Data awal (karyawan & libur nasional 2026) saat database masih kosong.
(function seed() {
  const file = path.join(__dirname, 'seed.json');
  if (!fs.existsSync(file)) return;
  const seedData = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!listDocs('employees').length) for (const e of seedData.SEED_EMPLOYEES || []) setDoc('employees', e.id, e);
  // Akun bersama portal requester AOH (dipakai di mode tanpa login).
  if (!getDoc('employees', 'aoh-requester')) setDoc('employees', 'aoh-requester', { id: 'aoh-requester', nik: '-', nama: 'Requester AOH', kode: 'REQ', jabatan: 'Portal Requester', lokasi: '-', role: 'Requester', msp: '', rot: null, jadwal: false, urut: 999 });
  if (!getDoc('config', 'holidays')) setDoc('config', 'holidays', { dates: seedData.SEED_HOLIDAYS || {} });
})();

/* ---------------- Sesi (cookie bertanda tangan HMAC) ---------------- */
const COOKIE = 'npae_sess';
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', CFG.secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}
function verify(token) {
  if (!token || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expect = crypto.createHmac('sha256', CFG.secret).update(body).digest('base64url');
  if (mac.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) { const [k, ...v] = part.trim().split('='); if (k === name) return decodeURIComponent(v.join('=')); }
  return null;
}
function setSession(res, sess) {
  const maxAge = CFG.sessionHours * 3600;
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(sign({ ...sess, exp: Date.now() + maxAge * 1000 }))}; Path=${CFG.basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${CFG.cookieSecure ? '; Secure' : ''}`);
}
function clearSession(res) { res.setHeader('Set-Cookie', `${COOKIE}=; Path=${CFG.basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=0${CFG.cookieSecure ? '; Secure' : ''}`); }

/* ---------------- LDAP ---------------- */
const escFilter = s => String(s).replace(/[\\*()\0]/g, c => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
const firstVal = v => Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
const asList = v => Array.isArray(v) ? v.map(String) : v ? [String(v)] : [];
function ldapClient() {
  const opts = { url: CFG.ldap.url, timeout: CFG.ldap.timeoutMs, connectTimeout: CFG.ldap.timeoutMs };
  if (/^ldaps:/i.test(CFG.ldap.url)) {
    opts.tlsOptions = { rejectUnauthorized: CFG.ldap.tlsRejectUnauthorized };
    if (CFG.ldap.caFile) opts.tlsOptions.ca = [fs.readFileSync(CFG.ldap.caFile)];
  }
  return new Client(opts);
}
function groupMatch(memberOf, wanted) {
  if (!wanted.length) return false;
  const norm = s => s.toLowerCase().replace(/\s+/g, '');
  const cns = memberOf.map(dn => { const m = /^cn=([^,]+)/i.exec(dn); return m ? m[1].toLowerCase() : ''; });
  return wanted.some(w => w.includes('=') ? memberOf.some(dn => norm(dn) === norm(w)) : cns.includes(w.toLowerCase()));
}
async function ldapAuthenticate(username, password) {
  const client = ldapClient();
  try {
    if (CFG.ldap.bindDn) await client.bind(CFG.ldap.bindDn, CFG.ldap.bindPassword);
    const attrs = ['dn', CFG.ldap.attrUsername, CFG.ldap.attrName, CFG.ldap.attrTitle, 'memberOf', 'mail'];
    if (CFG.ldap.attrNik) attrs.push(CFG.ldap.attrNik);
    const filter = CFG.ldap.userFilter.replace(/\{\{username\}\}/g, escFilter(username));
    const { searchEntries } = await client.search(CFG.ldap.baseDn, { scope: 'sub', filter, attributes: attrs, sizeLimit: 2 });
    if (searchEntries.length !== 1) return { ok: false, reason: 'notfound' };
    // Nama atribut LDAP tidak peka huruf besar/kecil: normalisasi ke huruf kecil.
    const entry = {};
    for (const [k, v] of Object.entries(searchEntries[0])) {
      const key = k === 'dn' ? 'dn' : k.toLowerCase();
      const empty = v === undefined || v === null || (Array.isArray(v) && !v.length);
      if (!empty || !(key in entry)) entry[key] = v;
    }
    const A = n => entry[String(n).toLowerCase()];
    await client.unbind().catch(() => {});
    const userClient = ldapClient();
    try { await userClient.bind(entry.dn, password); } catch { return { ok: false, reason: 'badpassword' }; } finally { await userClient.unbind().catch(() => {}); }
    const memberOf = asList(A('memberOf'));
    const role = groupMatch(memberOf, CFG.ldap.groupHead) ? 'Head NOP'
      : groupMatch(memberOf, CFG.ldap.groupNpae) ? 'NPAE'
      : groupMatch(memberOf, CFG.ldap.groupRequester) ? 'Requester' : null;
    return { ok: true, profile: {
      username: String(firstVal(A(CFG.ldap.attrUsername)) || username).toLowerCase(),
      nama: String(firstVal(A(CFG.ldap.attrName)) || username),
      nik: CFG.ldap.attrNik ? String(firstVal(A(CFG.ldap.attrNik)) || '') : '',
      jabatan: String(firstVal(A(CFG.ldap.attrTitle)) || ''),
      role,
    } };
  } finally { await client.unbind().catch(() => {}); }
}
function devAuthenticate(username, password) {
  for (const row of CFG.devUsers.split(';').map(s => s.trim()).filter(Boolean)) {
    const [u, p, role, nama, nik] = row.split(':');
    if (u && u.toLowerCase() === username.toLowerCase()) {
      if (p !== password) return { ok: false, reason: 'badpassword' };
      return { ok: true, profile: { username: u.toLowerCase(), nama: nama || u, nik: nik || '', jabatan: '', role: role || null } };
    }
  }
  return { ok: false, reason: 'notfound' };
}
/* Cocokkan akun LDAP ke data karyawan: ldapUser → NIK → nama persis. Buat baru bila belum ada. Role selalu ikut grup LDAP. */
function linkEmployee(profile) {
  const emps = listDocs('employees');
  const norm = s => String(s || '').trim().toLowerCase();
  let emp = emps.find(e => norm(e.ldapUser) === profile.username)
    || (profile.nik && emps.find(e => norm(e.nik) === norm(profile.nik)))
    || emps.find(e => !e.ldapUser && norm(e.nama) === norm(profile.nama));
  if (!emp) {
    emp = { id: 'u' + crypto.randomBytes(6).toString('hex'), nik: profile.nik || '-', nama: profile.nama,
      jabatan: profile.jabatan || (profile.role === 'Requester' ? 'Requester' : 'Junior Engineer'), lokasi: 'TBS', msp: '',
      rot: null, jadwal: false, urut: 100 + emps.length };
  }
  emp.ldapUser = profile.username;
  emp.role = profile.role;
  if (profile.nik && (!emp.nik || emp.nik === '-')) emp.nik = profile.nik;
  const { id, ...data } = emp;
  setDoc('employees', id, { ...data, id });
  return { ...data, id };
}

/* ---------------- Aturan akses ---------------- */
const COLLS = new Set(['employees', 'schedules', 'requests', 'mail', 'activity', 'realisasi', 'absen', 'aoh', 'config', 'ttd']);
const STAFF = s => s.role === 'NPAE' || s.role === 'Head NOP';
function canRead(s, coll, doc) {
  if (STAFF(s)) return true;
  if (coll === 'aoh' || coll === 'employees' || coll === 'config') return true;
  if (coll === 'mail') return !doc || (doc.to || []).includes(s.empId);
  return false;
}
function cleanEmployee(e, s) {
  if (!e) return e;
  const { pinHash, ...rest } = e;
  return STAFF(s) ? rest : { id: rest.id, nama: rest.nama, nik: rest.nik, kode: rest.kode, role: rest.role, jabatan: rest.jabatan, lokasi: rest.lokasi, urut: rest.urut };
}
/* Validasi tulis. Mengembalikan dokumen yang boleh disimpan, atau melempar Error dengan .status */
function guardWrite(s, coll, id, incoming, existing, op) {
  const deny = msg => { const e = new Error(msg || 'Akses ditolak'); e.status = 403; throw e; };
  if (!COLLS.has(coll)) deny('Koleksi tidak dikenal');
  if (coll === 'employees') {
    if (s.role !== 'Head NOP') deny('Hanya Head NOP yang dapat mengubah data karyawan');
    if (op !== 'delete') {
      // Role dan akun LDAP dikelola lewat grup LDAP: pertahankan nilai yang ada bila sudah ditautkan.
      if (existing && existing.ldapUser) { incoming.role = existing.role; incoming.ldapUser = existing.ldapUser; }
      delete incoming.pinHash;
    }
    return incoming;
  }
  if (coll === 'ttd') { // tanda tangan tersimpan: pemilik sendiri atau Head NOP
    if (!STAFF(s)) deny();
    if (s.role !== 'Head NOP' && id !== s.empId) deny('TTD hanya bisa diubah oleh pemiliknya atau Head NOP');
    const owner = getDoc('employees', id);
    if (!owner || (owner.role !== 'NPAE' && owner.role !== 'Head NOP')) deny('TTD hanya untuk tim NPAE dan Head NOP');
    if (op === 'delete') return null;
    const img = String((incoming && incoming.img) || '');
    if (!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 300000) deny('Format TTD tidak valid (PNG/JPG, maks. ±200 KB)');
    return { img, updatedAt: Date.now(), by: s.empId };
  }
  if (STAFF(s)) return incoming;
  // Requester
  if (coll === 'activity' && op === 'set' && !existing) return incoming;
  if (coll === 'mail') {
    if (op === 'set' && !existing) { const { attachFile, ...rest } = incoming; return { ...rest, from: s.nama }; }
    if (op === 'update' && existing && (existing.to || []).includes(s.empId)) {
      const readBy = Array.isArray(incoming.readBy) ? incoming.readBy.filter(x => x === s.empId || (existing.readBy || []).includes(x)) : existing.readBy;
      return { readBy };
    }
    deny();
  }
  if (coll === 'aoh') {
    if (op === 'delete') { if (existing && existing.createdBy === s.empId && existing.status === 'OPEN') return null; deny('AOH hanya bisa dihapus selama statusnya masih OPEN'); }
    if (!existing) return { ...incoming, createdBy: s.empId, pjId: null, status: 'OPEN', statusNote: '' };
    if (existing.createdBy !== s.empId || existing.status !== 'OPEN' || existing.pjId) deny('AOH hanya bisa diubah selama PJ Aktivasi belum ditentukan');
    const merged = op === 'update' ? { ...existing, ...incoming } : incoming;
    return { ...merged, createdBy: existing.createdBy, pjId: existing.pjId || null, status: existing.status, statusNote: existing.statusNote || '' };
  }
  deny();
}

/* ---------------- Query sederhana ---------------- */
function applyQuery(rows, q) {
  if (q.where) {
    const [f, op, v] = q.where;
    rows = rows.filter(r => {
      const x = r[f];
      switch (op) {
        case '==': return x === v; case '!=': return x !== v; case '<': return x < v; case '<=': return x <= v;
        case '>': return x > v; case '>=': return x >= v; case 'array-contains': return Array.isArray(x) && x.includes(v);
        case 'in': return Array.isArray(v) && v.includes(x); default: return false;
      }
    });
  }
  if (q.orderBy) { const f = q.orderBy, d = q.dir === 'desc' ? -1 : 1; rows.sort((a, b) => (a[f] === b[f] ? 0 : a[f] === undefined ? 1 : b[f] === undefined ? -1 : a[f] > b[f] ? d : -d)); }
  return rows.slice(0, Math.min(+q.limit || 1000, 2000));
}

/* ---------------- App ---------------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback, linklocal, uniquelocal');
/* Sub-path: terima permintaan dengan atau tanpa awalan BASE_PATH (proxy boleh memotong atau meneruskan awalannya). */
if (CFG.basePath) app.use((req, res, next) => {
  if (req.url === CFG.basePath) return res.redirect(301, CFG.basePath + '/');
  if (req.url.startsWith(CFG.basePath + '/') || req.url.startsWith(CFG.basePath + '?')) req.url = req.url.slice(CFG.basePath.length) || '/';
  next();
});
/* Upload bukti pekerjaan AOH (foto/PDF, maks. 10 MB): disimpan di folder uploads di samping database. */
const UPLOAD_DIR = path.join(path.dirname(CFG.dbFile), 'uploads');
const INDEX = path.join(__dirname, 'public', 'index.html');
/* Email notifikasi: setiap dokumen baru di koleksi "mail" juga dikirim lewat SMTP (lihat mailer.js). */
/* Setujui/Tolak pengajuan cuti langsung dari email (lihat actions.js). */
const actions = createActions({ secret: CFG.secret, appUrl: process.env.APP_URL || '', basePath: CFG.basePath, getDoc, setDoc, listDocs,
  validHours: +(process.env.MAIL_ACTION_HOURS || 72),
  // PDF final realisasi saat Head NOP menyetujui lewat email: dibuat di server dari snapshot report, disimpan sebagai lampiran.
  makeRealisasiPdf: (snap, opt, fileName) => ({ id: saveUpload(realisasiPdf(snap, opt, INDEX), fileName, 'application/pdf', 'system'), name: fileName }),
  onMail: (id, doc) => { doc.email = mailer.envelope(doc); setDoc('mail', id, doc); try { mailer.enqueue(id, doc); } catch (e) { console.error('Antrean email gagal:', e.message); } } });
const mailer = createMailer({ db, getDoc, uploadDir: UPLOAD_DIR, actionLinks: (a, empId) => actions.actionLinks(a, empId) });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
function saveUpload(buf, name, type, by) {
  const id = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(path.join(UPLOAD_DIR, id), buf);
  fs.writeFileSync(path.join(UPLOAD_DIR, id + '.json'), JSON.stringify({ name: String(name).slice(0, 200), type, size: buf.length, by, ts: Date.now() }));
  return id;
}
const okType = t => /^image\/(png|jpe?g|gif|webp|heic|heif|bmp)$/.test(t) || t === 'application/pdf';
const safeId = id => /^[a-z0-9]{8,40}$/.test(id);
app.post('/api/upload', express.json({ limit: '15mb' }), auth, (req, res) => {
  if (req.sess.role === 'Requester') return res.status(403).json({ error: 'Hanya tim NPAE yang bisa mengunggah bukti.' });
  const { name, type, data } = req.body || {};
  if (!okType(String(type || ''))) return res.status(400).json({ error: 'Hanya foto/gambar atau PDF.' });
  const buf = Buffer.from(String(data || ''), 'base64');
  if (!buf.length || buf.length > 10 * 1024 * 1024) return res.status(400).json({ error: 'Ukuran file 1 byte sampai 10 MB.' });
  const id = saveUpload(buf, name || 'bukti', type, req.sess.empId);
  res.json({ id, size: buf.length });
});
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin'); next(); });

const attempts = new Map(); // pembatas percobaan login per IP+username
function tooMany(key) { const now = Date.now(); const a = (attempts.get(key) || []).filter(t => now - t < 10 * 60000); attempts.set(key, a); return a.length >= 8; }
function noteFail(key) { const a = attempts.get(key) || []; a.push(Date.now()); attempts.set(key, a); }

app.get('/api/config', (req, res) => res.json({ authMode: CFG.authMode }));
/* Cuaca Jakarta untuk latar halaman masuk: Open-Meteo (tanpa API key), disegarkan tiap 30 menit.
   Bila server tidak punya akses internet, dipakai dokumen config/weather yang bisa diisi manual. */
const WX_LAT = process.env.WEATHER_LAT || '-6.2088', WX_LON = process.env.WEATHER_LON || '106.8456';
const WX_ON = process.env.WEATHER_ENABLED !== 'false';
let wxCache = null, wxAt = 0;
function wmoToKondisi(c) {
  if (c === 0) return ['cerah', 'Cerah']; if (c === 1 || c === 2) return ['cerah-berawan', 'Cerah berawan']; if (c === 3) return ['berawan', 'Berawan'];
  if (c === 45 || c === 48) return ['kabut', 'Berkabut']; if ([51, 53, 55, 56, 57, 61, 80].includes(c)) return ['hujan-ringan', 'Hujan ringan'];
  if ([63, 66, 81].includes(c)) return ['hujan', 'Hujan sedang']; if ([65, 67, 82].includes(c)) return ['hujan-lebat', 'Hujan lebat'];
  if (c >= 95) return ['petir', 'Hujan petir']; return ['berawan', 'Berawan'];
}
async function fetchWeather() {
  if (!WX_ON) return null;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${WX_LAT}&longitude=${WX_LON}&current=temperature_2m,weather_code&timezone=Asia%2FJakarta`;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(url, { signal: ctl.signal }); if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); const [kondisi, ket] = wmoToKondisi(j.current.weather_code);
    return { kondisi, ket, suhu: j.current.temperature_2m, sumber: 'Open-Meteo', updatedAt: Date.now() };
  } finally { clearTimeout(t); }
}
app.get('/api/public/weather', async (req, res) => {
  if (!wxCache || Date.now() - wxAt > 30 * 60000) {
    try { const w = await fetchWeather(); if (w) { wxCache = w; setDoc('config', 'weather', w); } } catch (e) { /* offline: pakai data tersimpan */ }
    wxAt = Date.now();
  }
  res.json({ weather: wxCache || getDoc('config', 'weather') || null });
});
// Dashboard AOH publik (hanya informasi, tanpa login): field ringkas tanpa kontak vendor.
// Bukti pekerjaan dari Dashboard AOH publik: hanya file yang memang tercatat sebagai bukti AOH tersebut (lihat & unduh).
app.get('/api/public/aoh/:aohId/file/:id', (req, res) => {
  const { aohId, id } = req.params; if (!safeId(id)) return res.status(404).end();
  const a = getDoc('aoh', aohId); if (!a || !(a.bukti || []).some(b => b && b.id === id && b.src === 'api')) return res.status(404).end();
  let meta; try { meta = JSON.parse(fs.readFileSync(path.join(UPLOAD_DIR, id + '.json'), 'utf8')); } catch (e) { return res.status(404).end(); }
  res.setHeader('Content-Type', meta.type);
  res.setHeader('Content-Disposition', `${req.query.dl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(UPLOAD_DIR, id));
});
app.get('/api/public/aoh', (req, res) => {
  const emps = new Map(listDocs('employees').map(e => [e.id, e]));
  const kode = e => e.kode || String(e.nama || '').replace(/[^A-Za-z\s]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 3).map(w => w[0]).join('').toUpperCase();
  const rows = listDocs('aoh').filter(a => a && a.tgl && a.noJar).map(a => {
    const pj = a.pjId ? emps.get(a.pjId) : null; const last = (a.history || []).slice(-1);
    return { id: a.id, noJar: a.noJar, pelanggan: a.pelanggan, jenis: a.jenis, jasa: a.jasa, pemohon: a.pemohon, tgl: a.tgl, jam: a.jam, jamEnd: a.jamEnd,
      status: a.status, statusNote: a.statusNote, buktiN: (a.bukti || []).length,
      bukti: (a.bukti || []).filter(b => b && b.src === 'api').map(b => ({ id: b.id, name: b.name, type: b.type, size: b.size, ts: b.ts, byNama: b.byNama, src: 'api' })), pjId: a.pjId || null, pjNama: pj ? pj.nama : '', pjKode: pj ? kode(pj) : '', createdAt: a.createdAt, history: last };
  });
  res.json({ rows });
});
// Mode tanpa login: daftar nama untuk dipilih di halaman masuk (tanpa field sensitif).
app.get('/api/public/employees', (req, res) => {
  if (CFG.authMode !== 'none') return res.status(404).json({ error: 'not found' });
  res.json({ rows: listDocs('employees').map(e => ({ id: e.id, nama: e.nama, nik: e.nik || '', kode: e.kode || '', role: e.role || 'NPAE', urut: e.urut || 99 })) });
});
app.post('/api/login', async (req, res) => {
  if (CFG.authMode === 'none') {
    const emp = getDoc('employees', String(req.body?.empId || ''));
    if (!emp) return res.status(404).json({ error: 'Nama tidak ditemukan di Data Karyawan.' });
    setSession(res, { empId: emp.id, role: emp.role, nama: emp.nama, user: '' });
    return res.json({ user: cleanEmployee({ ...emp, id: emp.id }, { role: emp.role }) });
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!username || !password) return res.status(400).json({ error: 'Isi username dan password.' });
  const key = `${req.ip}|${username.toLowerCase()}`;
  if (tooMany(key)) return res.status(429).json({ error: 'Terlalu banyak percobaan gagal. Coba lagi dalam 10 menit.' });
  let r;
  try { r = CFG.authMode === 'dev' ? devAuthenticate(username, password) : await ldapAuthenticate(username, password); }
  catch (e) { console.error('LDAP error:', e.message); return res.status(502).json({ error: 'Server LDAP tidak dapat dihubungi. Hubungi admin.' }); }
  if (!r.ok) { noteFail(key); return res.status(401).json({ error: 'Username atau password salah.' }); }
  if (!r.profile.role) return res.status(403).json({ error: 'Akun Anda belum terdaftar di grup aplikasi (NPAE, Head NOP, atau Requester AOH). Hubungi Head NOP.' });
  attempts.delete(key);
  const emp = linkEmployee(r.profile);
  setSession(res, { empId: emp.id, role: emp.role, nama: emp.nama, user: r.profile.username });
  res.json({ user: cleanEmployee(emp, { role: emp.role }) });
});
app.post('/api/logout', (req, res) => { clearSession(res); res.json({ ok: true }); });

function auth(req, res, next) {
  const s = verify(readCookie(req, COOKIE));
  if (!s) return res.status(401).json({ error: 'Sesi berakhir. Silakan login ulang.' });
  const emp = getDoc('employees', s.empId);
  if (!emp) return res.status(401).json({ error: 'Akun tidak ditemukan.' });
  req.sess = { ...s, role: emp.role, nama: emp.nama };
  next();
}
app.get('/api/file/:id', auth, (req, res) => {
  const id = req.params.id; if (!safeId(id)) return res.status(404).end();
  let meta; try { meta = JSON.parse(fs.readFileSync(path.join(UPLOAD_DIR, id + '.json'), 'utf8')); } catch (e) { return res.status(404).end(); }
  res.setHeader('Content-Type', meta.type); res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(meta.name)}"`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.sendFile(path.join(UPLOAD_DIR, id));
});
app.delete('/api/file/:id', auth, (req, res) => {
  const id = req.params.id; if (!safeId(id)) return res.status(404).end();
  let meta; try { meta = JSON.parse(fs.readFileSync(path.join(UPLOAD_DIR, id + '.json'), 'utf8')); } catch (e) { return res.status(404).end(); }
  if (meta.by !== req.sess.empId && req.sess.role !== 'Head NOP') return res.status(403).json({ error: 'Hanya pengunggah atau Head NOP yang bisa menghapus.' });
  for (const f of [id, id + '.json']) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch (e) { /* sudah tidak ada */ } }
  res.json({ ok: true });
});
app.get('/api/me', auth, (req, res) => res.json({ user: cleanEmployee({ ...getDoc('employees', req.sess.empId), id: req.sess.empId }, req.sess) }));

app.get('/api/doc/:coll/:id', auth, (req, res) => {
  const { coll, id } = req.params; if (!COLLS.has(coll)) return res.status(404).json({ error: 'not found' });
  const d = getDoc(coll, id);
  if (!canRead(req.sess, coll, d)) return res.status(403).json({ error: 'Akses ditolak' });
  res.json({ doc: coll === 'employees' ? cleanEmployee(d, req.sess) : d });
});
app.post('/api/query', auth, (req, res) => {
  const { coll, where, orderBy, dir, limit } = req.body || {};
  if (!COLLS.has(coll)) return res.status(404).json({ error: 'not found' });
  if (!canRead(req.sess, coll, null)) return res.status(403).json({ error: 'Akses ditolak' });
  let rows = listDocs(coll).filter(d => canRead(req.sess, coll, d));
  rows = applyQuery(rows, { where, orderBy, dir, limit });
  if (coll === 'employees') rows = rows.map(e => cleanEmployee(e, req.sess));
  res.json({ rows });
});
function write(op) {
  return (req, res) => {
    const { coll, id } = req.params;
    if (!/^[A-Za-z0-9_\-.~:@+]{1,200}$/.test(id)) return res.status(400).json({ error: 'id tidak valid' });
    const existing = COLLS.has(coll) ? getDoc(coll, id) : null;
    try {
      const incoming = op === 'delete' ? null : (req.body && typeof req.body === 'object' ? req.body : {});
      const allowed = guardWrite(req.sess, coll, id, incoming && { ...incoming }, existing, op);
      if (op === 'delete') { stmt.del.run(coll, id); return res.json({ ok: true }); }
      const next = op === 'update' ? { ...(existing || {}), ...allowed } : allowed;
      const size = Buffer.byteLength(JSON.stringify(next));
      if (size > 512 * 1024) return res.status(413).json({ error: 'Dokumen terlalu besar' });
      if (coll === 'mail' && op === 'set' && !existing) next.email = mailer.envelope(next); // amplop email dihitung di server (requester tidak melihat email karyawan)
      setDoc(coll, id, next);
      if (coll === 'mail' && op === 'set' && !existing) { try { mailer.enqueue(id, next); } catch (e) { console.error('Antrean email gagal:', e.message); } }
      res.json({ ok: true });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  };
}
app.put('/api/doc/:coll/:id', auth, write('set'));
app.patch('/api/doc/:coll/:id', auth, write('update'));
app.delete('/api/doc/:coll/:id', auth, write('delete'));

/* Halaman: index.html disajikan dengan penanda mode backend */
function page(req, res) {
  // Pustaka PDF disajikan dari server sendiri (tidak butuh akses internet) dan Google Fonts diganti font sistem bila offline.
  const html = fs.readFileSync(INDEX, 'utf8')
    .replace('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js', CFG.basePath + '/vendor/jspdf.umd.min.js')
    .replace('https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js', CFG.basePath + '/vendor/jspdf.plugin.autotable.min.js');
  const shell = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><script>window.NPAE_API=${JSON.stringify(CFG.basePath + '/api')};</script><style>:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}</style></head><body>${html}</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(shell);
}
app.get('/vendor/jspdf.umd.min.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules', 'jspdf', 'dist', 'jspdf.umd.min.js')));
app.get('/vendor/jspdf.plugin.autotable.min.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules', 'jspdf-autotable', 'dist', 'jspdf.plugin.autotable.min.js')));
actions.register(app);
/* Auto-approve 24 jam dijalankan server (tidak bergantung ada pengguna yang membuka aplikasi). */
const AUTO_ON = process.env.AUTO_APPROVE_ENABLED !== 'false';
if (AUTO_ON) {
  const runAuto = () => { try { const n = actions.runAuto(); if (n) console.log(`Auto-approve 24 jam: ${n} dokumen diproses.`); } catch (e) { console.error('Auto-approve gagal:', e.message); } };
  setTimeout(runAuto, 5000); const t = setInterval(runAuto, 60000); if (t.unref) t.unref();
}
app.get('/', page);
app.get('/index.html', page);
app.get('/healthz', (req, res) => res.json({ ok: true, auth: CFG.authMode, mail: mailer.status().enabled }));
/* Status & uji email (khusus Head NOP) */
app.get('/api/mail/status', auth, (req, res) => { if (req.sess.role !== 'Head NOP') return res.status(403).json({ error: 'Khusus Head NOP' }); res.json(mailer.status()); });
app.post('/api/mail/test', auth, async (req, res) => {
  if (req.sess.role !== 'Head NOP') return res.status(403).json({ error: 'Khusus Head NOP' });
  try { await mailer.sendTest(String(req.body?.to || '')); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
});

app.listen(CFG.port, () => console.log(`SIAP NPAE berjalan di http://localhost:${CFG.port}${CFG.basePath}/ (auth: ${CFG.authMode})`));

/* ---------------- util ---------------- */
function basePathOf(v) {
  let p = String(v || '').trim(); if (!p) return '';
  try { if (/^https?:\/\//i.test(p)) p = new URL(p).pathname; } catch (e) { return ''; }
  p = '/' + p.replace(/^\/+|\/+$/g, ''); return p === '/' ? '' : p;
}
function splitList(v) { return String(v || '').split(';').map(s => s.trim()).filter(Boolean); }
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line); if (!m || line.trim().startsWith('#')) continue;
    let v = m[2]; if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
