/* SIAP NPAE — Setujui/Tolak langsung dari email: pengajuan cuti/izin/sakit/training/ganti jadwal, dan report realisasi bulanan.
   Setiap email approval berisi tautan bertanda tangan (HMAC) yang khusus untuk satu penerima, satu pengajuan, dan satu tahap.
   GET menampilkan halaman konfirmasi (aman dari pemindai tautan email), POST yang benar-benar memproses. */
const crypto = require('crypto');

const HARI = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const SHIFT_HOURS = { P: 8, S: 8, M: 10, L: 0, C: 0, T: 8, SKT: 0, I: 0, OC: 0 };
const JENIS_CODE = { Cuti: 'C', Training: 'T', Sakit: 'SKT', Izin: 'I', 'Ganti Jadwal': null };
const AUTO_MS = 24 * 3600 * 1000;
const pad = n => String(n).padStart(2, '0');
const parseISO = s => { const [y, m, d] = String(s).split('-').map(Number); return { y, m, d }; };
const fmtDate = iso => { const { y, m, d } = parseISO(iso); return `${HARI[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${d} ${BULAN[m - 1]} ${y}`; };
const jksOf = row => (row || []).reduce((s, c) => s + (SHIFT_HOURS[c] || 0), 0);
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function createActions({ secret, appUrl, basePath, getDoc, setDoc, listDocs, onMail, makeRealisasiPdf = null, validHours = 72 }) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sig = body => crypto.createHmac('sha256', secret).update('act:' + body).digest('base64url').slice(0, 32);
  const heads = () => listDocs('employees').filter(e => e.role === 'Head NOP');
  const emp = id => getDoc('employees', id);
  const empName = id => (emp(id) || {}).nama || '—';
  const base = () => (appUrl || '').replace(/\/+$/, '') || basePath || '';

  function tokenFor(reqId, empId, stage, kind) {
    const body = b64({ ...(kind ? { k: kind } : {}), r: reqId, a: empId, s: stage, x: Date.now() + validHours * 3600e3 });
    return body + '.' + sig(body);
  }
  function readToken(t) {
    const [body, mac] = String(t || '').split('.');
    if (!body || !mac || mac.length !== 32) return null;
    const a = Buffer.from(sig(body)), b = Buffer.from(mac);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
  }
  /* Dipanggil mailer saat menyusun email untuk satu penerima. */
  function actionLinks(action, empId) {
    if (!action || String(empId).startsWith('email:')) return null;
    if (action.type === 'realisasi') {
      const d = getDoc('realisasi', action.id); const actor = emp(empId);
      if (!d || d.status !== 'submitted' || !actor || actor.role !== 'Head NOP') return null;
      const url = `${base()}/a/${tokenFor(action.id, empId, rlStage(d), 'rl')}`;
      return { approve: url + '?d=setujui', reject: url + '?d=tolak', hours: validHours };
    }
    if (action.type !== 'request') return null;
    const r = getDoc('requests', action.id); if (!r || r.status !== 'pending') return null;
    if (!canAct(r, emp(empId))) return null;
    const url = `${base()}/a/${tokenFor(action.id, empId, r.stage)}`;
    return { approve: url + '?d=setujui', reject: url + '?d=tolak', hours: validHours };
  }
  function canAct(r, actor) {
    if (!actor || !r || r.status !== 'pending') return false;
    if (actor.role === 'Head NOP') return true;
    return r.stage === 'pengganti' && r.penggantiId === actor.id;
  }

  const rlStage = d => 's' + (d.submittedAt || 0);
  const ymOf = id => { const m = /__(\d{4})-(\d{2})$/.exec(id) || []; return { y: +m[1], m: +m[2] }; };

  /* --- logika approval, setara dengan approveRequest/rejectRequest di aplikasi --- */
  function sendMail(to, subject, body, extra = {}) {
    const ids = [...new Set((Array.isArray(to) ? to : [to]).filter(Boolean))]; if (!ids.length) return;
    const id = uid();
    const doc = { to: ids, subject, body, from: extra.from || 'Sistem', ts: Date.now(), readBy: [], link: extra.link || null, attach: extra.attach || null, ...(extra.attachFile ? { attachFile: extra.attachFile } : {}), ...(extra.action ? { action: extra.action } : {}) };
    onMail(id, doc);
  }
  const logActivity = text => setDoc('activity', uid(), { text, ts: Date.now() });
  function reject(id, r, actor, note) {
    const label = actor.auto || actor.nama === 'Sistem' ? 'Ditolak otomatis' : actor.role === 'Head NOP' ? 'Ditolak Head NOP' : 'Ditolak pengganti';
    r.status = 'rejected'; r.stage = null;
    r.history = (r.history || []).concat([{ act: label + (actor.auto ? '' : ' (via email)'), by: actor.nama, ts: Date.now(), note }]);
    setDoc('requests', id, r);
    sendMail(r.empId, `[Ditolak] ${r.jenis} ${r.tanggal}`, `Pengajuan ${r.jenis} Anda tanggal ${fmtDate(r.tanggal)} ditolak oleh ${actor.nama}.${note ? `\nCatatan: ${note}` : ''}\n\nJadwal Final tidak berubah. Anda dapat membuat pengajuan baru.`, { link: { tab: 'cuti', id }, from: actor.nama });
    if (r.penggantiId && actor.id !== r.penggantiId) sendMail(r.penggantiId, `[Ditolak] ${empName(r.empId)} – ${r.jenis} ${r.tanggal}`, `Pengajuan ${r.jenis} ${empName(r.empId)} tanggal ${fmtDate(r.tanggal)} yang menunjuk Anda sebagai pengganti ditolak oleh ${actor.nama}. Jadwal Anda tidak berubah.`, { link: { tab: 'cuti', id }, from: actor.nama });
    logActivity(`Pengajuan ${r.jenis} ${empName(r.empId)} (${r.tanggal}) ditolak oleh ${actor.nama} lewat email.`);
    return 'Pengajuan ditolak. Pemohon sudah diberi tahu.';
  }
  function approve(id, r, actor) {
    const now = Date.now(); const by = actor.nama; const auto = !!actor.auto;
    if (r.stage === 'pengganti' && (auto || actor.role !== 'Head NOP')) {
      r.stage = 'head'; r.stageDeadline = now + AUTO_MS;
      r.history = (r.history || []).concat([{ act: auto ? 'Disetujui otomatis (pengganti tidak merespons 24 jam)' : 'Disetujui pengganti (via email)', by, ts: now }]);
      setDoc('requests', id, r);
      sendMail(heads().map(h => h.id), `[Approval] ${empName(r.empId)} – ${r.jenis} ${r.tanggal}`, `${empName(r.empId)} mengajukan ${r.jenis} tanggal ${fmtDate(r.tanggal)}${r.penggantiId ? ` dengan pengganti ${empName(r.penggantiId)} (sudah disetujui)` : ''}.\nAlasan: ${r.alasan}\n\nMohon approve atau reject. Jika tidak direspons dalam 24 jam, otomatis disetujui.`, { link: { tab: 'cuti', id }, from: by, action: { type: 'request', id } });
      sendMail(r.empId, `[Proses] ${r.jenis} ${r.tanggal} disetujui pengganti`, `Pengajuan ${r.jenis} Anda tanggal ${fmtDate(r.tanggal)} sudah disetujui pengganti dan kini menunggu Head NOP.`, { link: { tab: 'cuti', id }, from: by });
      logActivity(auto ? `Pengajuan ${r.jenis} ${empName(r.empId)} (${r.tanggal}) disetujui otomatis di tahap pengganti (24 jam tanpa respons).` : `Pengajuan ${r.jenis} ${empName(r.empId)} (${r.tanggal}) disetujui pengganti ${by} lewat email.`);
      return 'Terima kasih, pengajuan disetujui dan diteruskan ke Head NOP.';
    }
    const { y, m, d } = parseISO(r.tanggal); const key = `${y}-${pad(m)}`;
    const sd = getDoc('schedules', key);
    const cur = sd && sd.codes ? { emp: (sd.codes[r.empId] || [])[d - 1], peng: r.penggantiId ? (sd.codes[r.penggantiId] || [])[d - 1] : null } : null;
    if (!sd || sd.status !== 'final' || !cur || !r.orig || cur.emp !== r.orig.emp || (r.penggantiId && cur.peng !== r.orig.peng)) {
      reject(id, r, { ...actor, nama: 'Sistem' }, 'Jadwal Final sudah berubah sejak pengajuan dibuat, sehingga perubahan tidak bisa diterapkan.');
      return 'Jadwal Final sudah berubah sejak pengajuan dibuat, jadi pengajuan otomatis ditolak. Pemohon sudah diberi tahu.';
    }
    const code = JENIS_CODE[r.jenis];
    if (r.jenis === 'Ganti Jadwal') { sd.codes[r.empId][d - 1] = r.orig.peng; sd.codes[r.penggantiId][d - 1] = r.orig.emp; }
    else { sd.codes[r.empId][d - 1] = code; if (r.penggantiId) sd.codes[r.penggantiId][d - 1] = r.orig.emp; }
    sd.history = (sd.history || []).concat([{ act: `Update dari pengajuan ${r.jenis} ${empName(r.empId)} tgl ${d}`, by, ts: now }]).slice(-30);
    sd.updatedAt = now;
    setDoc('schedules', key, sd);
    r.status = 'approved'; r.stage = null;
    r.history = (r.history || []).concat([{ act: auto ? 'Disetujui otomatis (Head NOP tidak merespons 24 jam)' : 'Disetujui Head NOP (via email)', by, ts: now }, { act: 'JKS & Jadwal Final diperbarui', by: 'Sistem', ts: now }]);
    setDoc('requests', id, r);
    const jksE = jksOf(sd.codes[r.empId]), jksP = r.penggantiId ? jksOf(sd.codes[r.penggantiId]) : null;
    sendMail([r.empId, r.penggantiId], `[Disetujui] ${r.jenis} ${r.tanggal}`, `Pengajuan ${r.jenis} ${empName(r.empId)} tanggal ${fmtDate(r.tanggal)} DISETUJUI.\nJKS ${BULAN[m - 1]} ${y}: ${empName(r.empId)} ${jksE} jam${r.penggantiId ? `, ${empName(r.penggantiId)} ${jksP} jam` : ''}.`, { link: { tab: 'jadwal', y, m }, from: by });
    sendMail(listDocs('employees').filter(e => e.role !== 'Requester').map(e => e.id), `[Update Jadwal Final] ${BULAN[m - 1]} ${y}`, `Jadwal Final ${BULAN[m - 1]} ${y} diperbarui: ${empName(r.empId)} ${r.jenis}${r.penggantiId ? ` (pengganti ${empName(r.penggantiId)})` : ''} pada ${fmtDate(r.tanggal)}.`, { link: { tab: 'jadwal', y, m }, attach: { type: 'jadwal', y, m }, from: by });
    logActivity(`Pengajuan ${r.jenis} ${empName(r.empId)} (${r.tanggal}) disetujui ${auto ? 'otomatis (24 jam tanpa respons)' : `oleh ${by} lewat email`}; Jadwal Final diperbarui.`);
    return 'Pengajuan disetujui. Jadwal Final dan JKS sudah diperbarui, dan pemohon serta pengganti sudah diberi tahu.';
  }

  /* --- realisasi bulanan (setara previewRealisasi approve/reject di aplikasi) --- */
  const n1 = v => (Math.round((+v || 0) * 100) / 100).toLocaleString('id-ID', { maximumFractionDigits: 2 });
  function rlReject(id, d, actor, note) {
    const { y, m } = ymOf(id); const now = Date.now();
    Object.assign(d, { status: 'returned', note, reqSig: null, reqSignedAt: null });
    d.history = (d.history || []).concat([{ act: 'Not Approved (via email)', by: actor.nama, ts: now, note }]);
    setDoc('realisasi', id, d);
    sendMail(d.empId, `[Not Approved] Realisasi ${BULAN[m - 1]} ${y}`, `Report realisasi Anda ${BULAN[m - 1]} ${y} tidak disetujui oleh ${actor.nama}.\nCatatan: ${note}\n\nSilakan edit realisasi dan nomor jaringan lembur (AOH), lalu kirim ulang.`, { link: { tab: 'absen', emp: d.empId, y, m }, from: actor.nama });
    logActivity(`Realisasi ${empName(d.empId)} ${BULAN[m - 1]} ${y} dikembalikan (Not Approved) oleh ${actor.nama} lewat email.`);
    return 'Report dikembalikan ke pemohon beserta catatan Anda.';
  }
  function rlApprove(id, d, actor, ttd) {
    const { y, m } = ymOf(id); const now = Date.now(); const auto = !!actor.auto;
    let signer = actor;
    if (auto) { // TTD tersimpan Head NOP tetap dibubuhkan, PDF diberi keterangan kecil "Auto approved"
      const hs = heads(); const h = hs.find(x => { const t = getDoc('ttd', x.id); return t && t.img; }) || hs[0] || null;
      const t = h ? getDoc('ttd', h.id) : null; ttd = t && t.img ? t.img : null; signer = h || { id: null, nama: 'Head NOP', nik: '-' };
    }
    Object.assign(d, { status: 'approved', headSig: ttd, headSignedAt: now, headId: signer.id, autoApproved: auto });
    d.history = (d.history || []).concat([{ act: auto ? 'Disetujui otomatis (Head NOP tidak merespons 24 jam)' : 'Disetujui & ditandatangani Head NOP (via email)', by: actor.nama, ts: now }]);
    setDoc('realisasi', id, d);
    let attachFile = null;
    if (d.snap && makeRealisasiPdf) {
      try { attachFile = makeRealisasiPdf(d.snap, { status: 'approved', autoApproved: auto, reqSig: d.reqSig, reqSignedAt: d.reqSignedAt, headSig: ttd, headSignedAt: now, headNama: signer.nama, headNik: signer.nik, printedAt: now }, `Realisasi ${empName(d.empId)} - ${BULAN[m - 1]} ${y}.pdf`); }
      catch (e) { console.error('PDF realisasi gagal dibuat:', e.message); }
    }
    const t = (d.snap && d.snap.tot) || {};
    sendMail([d.empId, ...heads().map(h => h.id)], `[Final] Report Realisasi ${empName(d.empId)} – ${BULAN[m - 1]} ${y} (${auto ? 'disetujui otomatis' : 'PDF'})`,
      `Report realisasi ${empName(d.empId)} ${BULAN[m - 1]} ${y} ${auto ? 'disetujui otomatis oleh sistem karena tidak ada tindakan Head NOP dalam 24 jam sejak dikirim' : `telah disetujui dan ditandatangani oleh ${actor.nama} (Head NOP) lewat email`}.\nTotal realisasi ${n1(t.real)} jam, lembur ${n1(t.lembur)} jam, KJK ${n1(t.kjk)} jam, TKJK ${n1(t.tkjk)} jam.\n\n${attachFile ? 'PDF report final terlampir.' : 'PDF report final dapat diunduh di menu Realisasi Absensi.'}`,
      { link: { tab: 'absen', emp: d.empId, y, m }, attach: { type: 'realisasi', emp: d.empId, y, m }, attachFile, from: actor.nama });
    logActivity(auto ? `Realisasi ${empName(d.empId)} ${BULAN[m - 1]} ${y} disetujui otomatis (24 jam tanpa tindakan Head NOP).` : `Realisasi ${empName(d.empId)} ${BULAN[m - 1]} ${y} disetujui dan ditandatangani ${actor.nama} lewat email.`);
    return `Report realisasi disetujui dan TTD Anda sudah dibubuhkan. ${attachFile ? 'PDF final' : 'Notifikasi'} sudah dikirim ke ${empName(d.empId)} dan Head NOP.`;
  }
  function rlSummary(id, d) {
    const { y, m } = ymOf(id); const t = (d.snap && d.snap.tot) || null;
    const missing = d.snap ? d.snap.rows.filter(r => r.lembur > 0 && !String(r.aoh || '').trim()).length : 0;
    return `<dl><dt>Pemohon</dt><dd>${esc(empName(d.empId))}</dd><dt>Periode</dt><dd>${esc(BULAN[m - 1] + ' ' + y)}</dd>
${t ? `<dt>Hari hadir</dt><dd>${t.hadir}</dd><dt>Realisasi</dt><dd>${n1(t.real)} jam (JKS ${n1(t.jks)}, JKN ${n1(t.jkn)})</dd><dt>Lembur</dt><dd>${n1(t.lembur)} jam${missing ? ` · <b style="color:#c94040">${missing} baris tanpa no. AOH</b>` : ''}</dd><dt>KJK / TKJK</dt><dd>${n1(t.kjk)} / ${n1(t.tkjk)} jam</dd>` : ''}
${d.submittedAt ? `<dt>Dikirim</dt><dd>${esc(new Date(d.submittedAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'short' }))} WIB</dd>` : ''}</dl>`;
  }

  /* --- halaman --- */
  function page(title, inner, tone = 'info') {
    const col = { info: '#1565c0', ok: '#2e9d57', no: '#c94040', warn: '#b86e00' }[tone];
    return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · SIAP NPAE</title>
<style>body{margin:0;background:#f4f7fb;font:16px/1.55 "Segoe UI",Roboto,Arial,sans-serif;color:#1d2b3a}.c{max-width:560px;margin:6vh auto;background:#fff;border:1px solid #d5dde7;border-radius:12px;overflow:hidden}
.t{background:#0b2a55;color:#fff;padding:16px 22px;border-bottom:4px solid #f28c28}.t b{font-size:18px}.t span{display:block;font-size:12px;opacity:.85}.b{padding:22px}
h1{font-size:20px;margin:0 0 12px;color:${col}}.sig{display:flex;gap:12px;align-items:center;border:1px solid #d5dde7;border-radius:8px;padding:10px;margin:0 0 6px;font-size:13px}.sig img{height:54px;max-width:170px;background:#fff;border:1px solid #d5dde7;border-radius:4px}dl{display:grid;grid-template-columns:120px 1fr;gap:6px 12px;margin:0 0 16px;font-size:14px}dt{color:#5b6b7d}dd{margin:0}
textarea{width:100%;min-height:70px;font:inherit;border:1px solid #c6d2e1;border-radius:8px;padding:8px;box-sizing:border-box}
.btn{border:0;border-radius:8px;padding:12px 22px;font:700 16px inherit;color:#fff;cursor:pointer;min-height:44px}.ok{background:#2e9d57}.no{background:#c94040}.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px}
a{color:#1565c0}.f{font-size:12px;color:#5b6b7d;margin-top:16px}</style></head><body><div class="c"><div class="t"><b>SIAP NPAE</b><span>Sistem Informasi Absensi &amp; Pekerjaan · Service Provisioning</span></div><div class="b"><h1>${esc(title)}</h1>${inner}
<p class="f"><a href="${esc(base() + '/')}">Buka SIAP NPAE</a></p></div></div></body></html>`;
  }
  function load(token) {
    const t = readToken(token);
    if (!t) return { err: ['Tautan tidak valid', 'Tautan ini tidak dikenali. Buka SIAP NPAE untuk memproses pengajuan.'] };
    if (Date.now() > t.x) return { err: ['Tautan kedaluwarsa', `Tautan di email ini sudah tidak berlaku. Silakan proses lewat menu ${t.k === 'rl' ? 'Realisasi Absensi' : 'Cuti &amp; Pengganti'} di SIAP NPAE.`] };
    if (t.k === 'rl') {
      const d = getDoc('realisasi', t.r); const actor = emp(t.a);
      if (!d) return { err: ['Report tidak ditemukan', 'Report realisasi ini sudah dihapus.'] };
      if (d.status !== 'submitted' || rlStage(d) !== t.s) return { err: ['Sudah diproses', `Report ini sudah berstatus <b>${esc({ approved: 'disetujui', returned: 'dikembalikan (Not Approved)', draft: 'draft', submitted: 'dikirim ulang (gunakan email terbaru)' }[d.status] || d.status)}</b>. Tidak ada yang perlu dilakukan.`], tone: 'warn' };
      if (!actor || actor.role !== 'Head NOP') return { err: ['Tidak berwenang', 'Hanya Head NOP yang dapat menyetujui report realisasi.'] };
      return { t, d, actor, rl: true };
    }
    const r = getDoc('requests', t.r); const actor = emp(t.a);
    if (!r) return { err: ['Pengajuan tidak ditemukan', 'Pengajuan ini sudah dihapus.'] };
    if (r.status !== 'pending') return { err: ['Sudah diproses', `Pengajuan ini sudah berstatus <b>${esc({ approved: 'disetujui', rejected: 'ditolak', cancelled: 'dibatalkan' }[r.status] || r.status)}</b>. Tidak ada yang perlu dilakukan.`], tone: 'warn' };
    if (r.stage !== t.s && !(actor && actor.role === 'Head NOP')) return { err: ['Tahap sudah berubah', 'Pengajuan ini sudah melewati tahap Anda. Tidak ada yang perlu dilakukan.'], tone: 'warn' };
    if (!canAct(r, actor)) return { err: ['Tidak berwenang', 'Akun Anda tidak berwenang memproses pengajuan ini.'] };
    return { t, r, actor };
  }
  function summary(r) {
    const swap = r.jenis === 'Ganti Jadwal' && r.orig ? `Tukar ${r.orig.emp} ⇄ ${r.orig.peng}` : r.orig ? `Shift ${r.orig.emp} → ${JENIS_CODE[r.jenis]}` : '-';
    return `<dl><dt>Pemohon</dt><dd>${esc(empName(r.empId))}</dd><dt>Jenis</dt><dd>${esc(r.jenis)}</dd><dt>Tanggal</dt><dd>${esc(fmtDate(r.tanggal))}</dd><dt>Perubahan</dt><dd>${esc(swap)}</dd>
${r.penggantiId ? `<dt>Pengganti</dt><dd>${esc(empName(r.penggantiId))}</dd>` : ''}<dt>Alasan</dt><dd>${esc(r.alasan || '-')}</dd>${r.status === 'pending' ? `<dt>Tahap</dt><dd>${r.stage === 'pengganti' ? 'Menunggu persetujuan pengganti' : 'Menunggu Head NOP'}</dd>` : ''}</dl>`;
  }
  function register(app) {
    const noStore = res => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'"); res.setHeader('Referrer-Policy', 'no-referrer'); };
    app.get('/a/:token', (req, res) => {
      noStore(res); const L = load(req.params.token);
      if (L.err) return res.status(L.tone ? 200 : 400).send(page(L.err[0], `<p>${L.err[1]}</p>`, L.tone || 'no'));
      const want = req.query.d === 'tolak' ? 'tolak' : 'setujui';
      if (L.rl) {
        const ttd = getDoc('ttd', L.actor.id); const img = ttd && ttd.img;
        const form = want === 'tolak'
          ? `<form method="post"><input type="hidden" name="d" value="tolak"><label for="n">Catatan untuk pemohon (wajib)</label><textarea id="n" name="note" maxlength="500" required placeholder="Contoh: nomor AOH tanggal 14 salah"></textarea><div class="row"><button class="btn no" type="submit">Not Approved</button></div></form><p class="f">Berubah pikiran? <a href="?d=setujui">Setujui saja</a>.</p>`
          : img ? `<p style="font-size:14px;margin:0 0 6px">TTD yang akan dibubuhkan di PDF:</p><div class="sig"><img src="${esc(img)}" alt="TTD tersimpan"><span>TTD tersimpan ${esc(L.actor.nama)}<br>dari Data Karyawan</span></div><form method="post"><input type="hidden" name="d" value="setujui"><div class="row"><button class="btn ok" type="submit">Setujui &amp; tanda tangan</button></div></form><p class="f">Ingin menolak? <a href="?d=tolak">Not Approved dengan catatan</a>.</p>`
          : `<p style="color:#b86e00"><b>TTD Anda belum tersimpan.</b> Unggah TTD di menu Data Karyawan (kolom TTD) di SIAP NPAE, lalu klik lagi tombol Setujui di email ini. Atau setujui langsung di menu Realisasi Absensi.</p><p class="f">Ingin menolak? <a href="?d=tolak">Not Approved dengan catatan</a>.</p>`;
        return res.send(page(`Halo ${L.actor.nama}`, `<p>Konfirmasi keputusan Anda untuk report realisasi berikut (PDF ada di lampiran email):</p>${rlSummary(L.t.r, L.d)}${form}`));
      }
      const form = want === 'tolak'
        ? `<form method="post"><input type="hidden" name="d" value="tolak"><label for="n">Alasan penolakan (opsional)</label><textarea id="n" name="note" maxlength="500"></textarea><div class="row"><button class="btn no" type="submit">Tolak pengajuan</button></div></form><p class="f">Berubah pikiran? <a href="?d=setujui">Setujui saja</a>.</p>`
        : `<form method="post"><input type="hidden" name="d" value="setujui"><div class="row"><button class="btn ok" type="submit">Setujui pengajuan</button></div></form><p class="f">Ingin menolak? <a href="?d=tolak">Tolak pengajuan</a>.</p>`;
      res.send(page(`Halo ${L.actor.nama}`, `<p>Konfirmasi keputusan Anda untuk pengajuan berikut:</p>${summary(L.r)}${form}`));
    });
    app.post('/a/:token', require('express').urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
      noStore(res); const L = load(req.params.token);
      if (L.err) return res.status(L.tone ? 200 : 400).send(page(L.err[0], `<p>${L.err[1]}</p>`, L.tone || 'no'));
      const id = L.t.r, r = L.r;
      if (L.rl) {
        try {
          if (req.body && req.body.d === 'tolak') {
            const note = String(req.body.note || '').trim().slice(0, 500);
            if (!note) return res.status(400).send(page('Catatan wajib diisi', `<p>Tulis catatan agar pemohon tahu apa yang perlu diperbaiki.</p><p><a href="?d=tolak">Kembali</a></p>`, 'warn'));
            const msg = rlReject(id, L.d, L.actor, note);
            return res.send(page('Report dikembalikan', `<p>${esc(msg)}</p>${rlSummary(id, L.d)}`, 'no'));
          }
          const ttd = getDoc('ttd', L.actor.id);
          if (!ttd || !ttd.img) return res.status(409).send(page('TTD belum tersimpan', '<p>Unggah TTD Anda di menu Data Karyawan, lalu klik lagi tombol Setujui di email.</p>', 'warn'));
          const msg = rlApprove(id, L.d, L.actor, ttd.img);
          return res.send(page('Berhasil disetujui', `<p>${esc(msg)}</p>${rlSummary(id, L.d)}`, 'ok'));
        } catch (e) { console.error('Aksi email realisasi gagal:', e); return res.status(500).send(page('Gagal memproses', '<p>Terjadi kesalahan. Silakan proses lewat aplikasi SIAP NPAE.</p>', 'no')); }
      }
      try {
        const msg = req.body && req.body.d === 'tolak' ? reject(id, r, L.actor, String(req.body.note || '').trim().slice(0, 500)) : approve(id, r, L.actor);
        const ok = !(req.body && req.body.d === 'tolak') && !/ditolak/i.test(msg);
        res.send(page(ok ? 'Berhasil disetujui' : 'Pengajuan ditolak', `<p>${esc(msg)}</p>${summary(r)}`, ok ? 'ok' : 'no'));
      } catch (e) { console.error('Aksi email gagal:', e); res.status(500).send(page('Gagal memproses', '<p>Terjadi kesalahan. Silakan proses lewat aplikasi SIAP NPAE.</p>', 'no')); }
    });
  }
  /* Auto-approve 24 jam, dijalankan server tiap menit: pengajuan cuti/izin/sakit/training/ganti jadwal per tahap, dan report realisasi. */
  const SYS = { id: 'system', nama: 'Sistem (otomatis 24 jam)', role: 'Head NOP', auto: true };
  function runAuto(now = Date.now()) {
    let n = 0;
    for (const r of listDocs('requests')) {
      if (r.status !== 'pending' || !r.stageDeadline || r.stageDeadline > now) continue;
      const { id, ...doc } = r;
      try { approve(id, doc, SYS); n++; } catch (e) { console.error('Auto-approve pengajuan gagal:', id, e.message); }
    }
    for (const d of listDocs('realisasi')) {
      if (d.status !== 'submitted' || !d.submittedAt || d.submittedAt + AUTO_MS > now) continue;
      const { id, ...doc } = d;
      try { rlApprove(id, doc, SYS, null); n++; } catch (e) { console.error('Auto-approve realisasi gagal:', id, e.message); }
    }
    return n;
  }
  return { actionLinks, register, tokenFor, readToken, runAuto };
}
module.exports = { createActions };
