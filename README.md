# SIAP NPAE (self-hosted)

Panduan pengguna (flowchart & WI) ada di folder [`docs/panduan`](docs/panduan).

Versi aplikasi SIAP NPAE yang dipasang di server internal. Tampilan dan fiturnya sama dengan versi artifact: jadwal shift, absensi web, cuti & pengganti, realisasi + tanda tangan digital, Dashboard AOH, Kegiatan AOH, data karyawan, dan inbox.

## Mode login
- **`AUTH_MODE=none` (bawaan, dipakai sekarang):** tanpa password dan tanpa LDAP. Pengguna memilih **Tim NPAE** atau **Requester AOH**, lalu memilih namanya. Menu tetap mengikuti role di Data Karyawan, jadi requester tetap hanya melihat Dashboard AOH, Input AOH, dan Inbox. Akun requester baru ditambahkan oleh Head NOP di menu Data Karyawan dengan role *Requester*. Karena tanpa password, pasang hanya di jaringan internal.
- **`AUTH_MODE=ldap` (nanti):** login dengan akun kantor; role diambil dari grup LDAP. Lihat bagian LDAP di bawah.

Dalam kedua mode:
- **Data tersimpan di SQLite di server.** Akses requester dibatasi oleh server: requester hanya bisa membaca dan menulis data AOH, membuka inbox miliknya sendiri, dan melihat daftar nama karyawan (tanpa detail).

## Kebutuhan
- Node.js 18 atau lebih baru (disarankan 20 LTS), atau Docker.
- Untuk mode LDAP saja: akses jaringan ke server LDAP (port 389/636) dan akun layanan untuk mencari user.

## Deploy dari GitHub (disarankan)
Kode disimpan di repo GitHub *private*. File `.env`, database, dan folder `uploads` tidak pernah masuk repo (lihat `.gitignore`).

**Pertama kali di server produksi**
```bash
git clone https://github.com/azzinar/siap-npae.git
cd siap-npae
cp .env.example .env        # isi sesuai kebutuhan (mode login, SMTP, APP_URL, dll.)
docker compose up -d --build
```
Karena repo private, server butuh akses baca: login dengan `gh auth login`, atau pakai *deploy key* read-only (GitHub → Settings → Deploy keys).

**Setiap ada update**
```bash
cd siap-npae
git pull
docker compose up -d --build   # data tetap aman di volume npae-data
```
Rollback ke versi sebelumnya: lihat `git log --oneline`, lalu `git checkout <commit>` dan jalankan ulang `docker compose up -d --build`.

## Dipasang di sub-path (reverse proxy)
Contoh produksi: `https://primbon.lintasarta.co.id/siap-npae/`. Isi `APP_URL` dengan alamat tersebut (atau `BASE_PATH=/siap-npae`). Aplikasi menerima permintaan baik bila proxy meneruskan awalan `/siap-npae` maupun bila memotongnya. Contoh Nginx:
```nginx
location /siap-npae/ {
    proxy_pass http://127.0.0.1:8080;          # awalan /siap-npae ikut diteruskan
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 20m;                  # upload bukti s.d. 10 MB
}
```
Karena diakses lewat HTTPS, isi `COOKIE_SECURE=true`.

## Instalasi tanpa Docker
```bash
npm ci --omit=dev
cp .env.example .env      # opsional; tanpa .env aplikasi jalan dengan mode tanpa login di port 8080
node server.js            # buka http://SERVER:8080
```
Agar aplikasi tetap berjalan setelah server restart, jalankan lewat systemd atau pm2, misalnya `pm2 start server.js --name npae`.

## Instalasi dengan Docker
```bash
docker compose up -d --build     # .env opsional

```
Database tersimpan di volume `npae-data`.

## Konfigurasi penting (.env)
| Variabel | Keterangan |
|---|---|
| `AUTH_MODE` | `none` (pilih nama, tanpa password) atau `ldap`. |
| `SESSION_SECRET` | Opsional. Bila kosong dibuat otomatis dan disimpan di folder database. |
| `LDAP_URL` | Contoh `ldaps://dc01.kantor.local:636` atau `ldap://dc01.kantor.local:389`. |
| `LDAP_BIND_DN` / `LDAP_BIND_PASSWORD` | Akun layanan untuk mencari user. |
| `LDAP_BASE_DN` | Contoh `DC=kantor,DC=local`. |
| `LDAP_USER_FILTER` | AD: `(sAMAccountName={{username}})`. OpenLDAP: `(uid={{username}})`. |
| `LDAP_ATTR_NIK` | Atribut berisi NIK (mis. `employeeID`), dipakai untuk menautkan akun ke data karyawan yang sudah ada. |
| `LDAP_GROUP_HEAD` / `LDAP_GROUP_NPAE` / `LDAP_GROUP_REQUESTER` | Nama CN grup atau DN lengkap. Pisahkan dengan `;` bila lebih dari satu. Grup dibaca dari atribut `memberOf` user. |
| `LDAP_CA_FILE` | Sertifikat CA internal untuk `ldaps://` bila diperlukan. |
| `COOKIE_SECURE` | Isi `true` bila aplikasi diakses lewat HTTPS (disarankan, misalnya di belakang reverse proxy Nginx). |

## Mode LDAP: cara akun ditautkan ke data karyawan
Saat seseorang login pertama kali, server mencari data karyawan yang cocok dengan urutan berikut:
1. Username LDAP yang sudah tersimpan.
2. NIK, bila `LDAP_ATTR_NIK` diisi.
3. Nama lengkap yang sama persis.

Bila tidak ada yang cocok, data karyawan baru dibuat otomatis. Head NOP lalu bisa melengkapinya di menu **Data Karyawan**, termasuk pola rotasi, MSP, dan kode PJ. Role selalu mengikuti grup LDAP setiap kali login.

Database baru otomatis berisi data karyawan NPAE (beserta email) dan kalender libur nasional 2026, sama seperti versi artifact.

## Uji coba tanpa server LDAP
- `AUTH_MODE=dev` bersama `DEV_USERS` (lihat `.env.example`) memungkinkan login dengan akun uji. **Jangan dipakai di produksi.**
- Server LDAP tiruan untuk pengujian juga tersedia: jalankan `npm install` lalu `node test/mock-ldap.js` (berjalan di `ldap://127.0.0.1:3890`, base `dc=contoh,dc=co,dc=id`, akun layanan `cn=svc-npae,ou=service,dc=contoh,dc=co,dc=id` / `svcpass`). Akun uji yang tersedia:
  - `aridho` / `rahasia1` (grup NPAE-Team)
  - `azzinar` / `rahasia2` (grup NOP-Head)
  - `hlubis` / `rahasia3` (grup AOH-Requester)

## Catatan
- Pembaruan data antar pengguna disegarkan otomatis setiap 20 detik.
- Pustaka PDF (jsPDF) disajikan dari server sendiri, sehingga export PDF tetap jalan tanpa akses internet.
- Backup: cukup salin file database (`DB_FILE`) secara berkala.

## Latar cuaca halaman masuk
Halaman masuk menampilkan langit, awan, hujan, atau petir sesuai cuaca Jakarta dan jam WIB. Server mengambil data dari Open-Meteo (gratis, tanpa API key) setiap 30 menit. Bila server tidak punya akses internet, isi `WEATHER_ENABLED=false`; latar tetap tampil mengikuti jam WIB.

## Email notifikasi
Setiap notifikasi yang masuk Inbox aplikasi juga dikirim ke email penerima (kolom **Email** di Data Karyawan) lewat SMTP kantor.

| Kejadian | Penerima | Lampiran |
|---|---|---|
| Draft jadwal disubmit | Head NOP | PDF draft jadwal |
| Jadwal final / diperbarui | Seluruh tim NPAE & Head NOP | PDF jadwal final |
| Cuti / tukar jadwal diajukan | Pengganti, lalu Head NOP | – |
| Cuti disetujui / ditolak (termasuk otomatis 24 jam) | Pemohon & pengganti | – |
| Realisasi dikirim (ditandatangani pemohon) | Head NOP (dengan tombol Setujui/Tolak) & pemohon | PDF realisasi 2 halaman |
| Realisasi disetujui / Not Approved | Karyawan & Head NOP | PDF realisasi final bertanda tangan |
| AOH baru | Tim NPAE, Head NOP & **NPAE-Pusat@lintasarta.co.id** (atur di `MAIL_AOH_NEW_TO`) | – |
| PJ AOH ditetapkan / AOH dihapus | PJ | – |
| Status AOH berubah | Head NOP | – |

**Cara mengaktifkan**
1. Minta ke tim IT/Messaging: host & port SMTP relay, akun pengirim (mis. `siap-noreply@lintasarta.co.id`) beserta password bila relay butuh login, dan izin firewall dari server SIAP ke SMTP.
2. Isi bagian *Email notifikasi* di `.env`, lalu `MAIL_ENABLED=true` dan `APP_URL` sesuai alamat aplikasi.
3. Uji dari server: `npm run mail:test -- alamat@lintasarta.co.id` (Docker: `docker compose exec npae node test/mail-test.js alamat@lintasarta.co.id`).
4. Restart aplikasi. Head NOP dapat melihat status pengiriman dan mengirim email uji di menu **Data Karyawan**.

**Cara kerja**
- Email dimasukkan ke antrean (tabel `mail_outbox` di database) lalu dikirim di belakang layar, jadi aplikasi tidak melambat bila SMTP lambat.
- Bila SMTP gagal, pengiriman dicoba ulang otomatis hingga 8 kali (jeda 1 menit sampai 6 jam). Penolakan permanen (kode 55x) tidak diulang.
- Penerima yang belum punya email dilewati; notifikasinya tetap ada di Inbox.
- PDF lampiran dibuat oleh browser pengirim lalu disimpan di folder `uploads` di samping database. Khusus realisasi yang disetujui lewat email, PDF final dibuat oleh server (`pdf-realisasi.js`) memakai kode tata letak yang sama dari `public/index.html`.
- Status: `GET /healthz` menampilkan `mail: true/false`; detail antrean ada di menu Data Karyawan (Head NOP).

## Setujui / Tolak langsung dari email
Email approval pengajuan Cuti, Training, Sakit, Izin, dan Ganti Jadwal berisi tombol **✔ Setujui** dan **✖ Tolak**.
- Pengganti menerima email dengan tombol untuk tahap pengganti; setelah ia setuju, Head NOP menerima email dengan tombol untuk tahap akhir. Head NOP boleh langsung memutuskan di tahap mana pun.
- Setiap tombol bersifat **pribadi** (satu email per penerima), ditandatangani dengan `SESSION_SECRET`, hanya untuk satu pengajuan dan satu tahap, dan berlaku `MAIL_ACTION_HOURS` jam (bawaan 72).
- Klik tombol membuka halaman konfirmasi SIAP NPAE berisi ringkasan pengajuan; keputusan baru diproses setelah tombol di halaman itu ditekan. Ini disengaja: Microsoft 365 (Safe Links) dan antivirus email membuka setiap tautan secara otomatis, sehingga tautan yang langsung memproses akan menyetujui pengajuan tanpa sepengetahuan penerima.
- Saat disetujui Head NOP, Jadwal Final dan JKS diperbarui otomatis, dan pemohon, pengganti, serta tim menerima email pemberitahuan. Tautan yang sudah dipakai, kedaluwarsa, atau diubah akan ditolak.
- Halaman konfirmasi bisa dibuka tanpa login, jadi `APP_URL` harus berupa alamat yang bisa dijangkau penerima (mis. dari jaringan kantor/VPN).


### Realisasi bulanan
- Email `[Approval Realisasi]` ke Head NOP berisi PDF realisasi (2 halaman) dan tombol **✔ Setujui** / **✖ Tolak**.
- **Setujui** membubuhkan **TTD tersimpan** Head NOP (diunggah di menu Data Karyawan, kolom TTD). Bila Head NOP belum punya TTD tersimpan, halaman konfirmasi meminta mengunggah dulu atau menyetujui lewat aplikasi.
- **Tolak** (Not Approved) wajib diberi catatan; report kembali ke pemohon untuk diperbaiki.
- Tautan hanya berlaku untuk pengiriman report itu: bila pemohon mengirim ulang, tautan di email lama otomatis tidak berlaku.

## TTD tersimpan
Tim NPAE dan Head NOP dapat mengunggah tanda tangan (foto/scan PNG/JPG atau digambar langsung) di menu **Data Karyawan → kolom TTD**. Latar gambar dibersihkan otomatis. Tim NPAE hanya bisa mengubah TTD miliknya sendiri; Head NOP bisa mengubah semua. TTD disimpan di koleksi `ttd` database dan tidak bisa dibaca akun requester.

## Auto-approve 24 jam
Server memeriksa tiap menit dan menyetujui otomatis bila tidak ada tindakan selama 24 jam, walau tidak ada yang membuka aplikasi:
- **Pengajuan cuti/izin/sakit/training/ganti jadwal**: per tahap. Tahap pengganti diteruskan ke Head NOP (24 jam baru), tahap Head NOP langsung disetujui dan Jadwal Final/JKS diperbarui. Bila Jadwal Final sudah berubah, pengajuan ditolak otomatis.
- **Report realisasi**: 24 jam sejak dikirim pemohon. TTD tersimpan Head NOP tetap dibubuhkan dengan keterangan kecil "Auto approved" (cap "DISETUJUI OTOMATIS" hanya bila Head NOP belum punya TTD tersimpan) dan dikirim ke pemohon & Head NOP.
Matikan dengan `AUTO_APPROVE_ENABLED=false` di `.env`.
