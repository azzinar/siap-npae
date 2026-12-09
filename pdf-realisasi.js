/* SIAP NPAE — membuat PDF Realisasi di server (dipakai saat Head NOP menyetujui lewat email).
   Kode tata letak PDF tidak diduplikasi: diambil dari blok @@PDF-REALISASI di public/index.html,
   sehingga PDF dari server sama persis dengan PDF yang diunduh di aplikasi. */
const fs = require('fs');
const path = require('path');
const { jsPDF } = require('jspdf');
const { applyPlugin } = require('jspdf-autotable');
applyPlugin(jsPDF);

let cache = null;
function loadBlock(file) {
  const src = fs.readFileSync(file, 'utf8');
  const a = src.indexOf('/* @@PDF-REALISASI-START'), b = src.indexOf('/* @@PDF-REALISASI-END */');
  if (a < 0 || b < a) throw new Error('Blok PDF realisasi tidak ditemukan di ' + file);
  // eslint-disable-next-line no-new-func
  return new Function(src.slice(a, b) + '\nreturn { buildRealisasiPdf, mspInfo };')();
}
function lib(file) {
  const f = file || path.join(__dirname, 'public', 'index.html');
  const m = fs.statSync(f).mtimeMs;
  if (!cache || cache.f !== f || cache.m !== m) cache = { f, m, lib: loadBlock(f) };
  return cache.lib;
}
/* snap = doc.snap yang disimpan aplikasi saat pemohon submit; opt = tanda tangan & status. Mengembalikan Buffer PDF. */
function realisasiPdf(snap, opt, file) {
  const pdf = lib(file).buildRealisasiPdf(jsPDF, snap, opt);
  return Buffer.from(pdf.output('arraybuffer'));
}
module.exports = { realisasiPdf, loadBlock };
