<p align="center">
  <img src="assets/banner.jpg" alt="KontenHub Banner" width="100%" />
</p>

<h1 align="center">KontenHub</h1>

<p align="center">
  <strong>Self-Hosted Multi-Platform Content Operations, NAS Video Streaming &amp; AI Team Collaboration Hub</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Dependencies-Zero%20npm-6366f1?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/Platforms-YouTube%20%26%20Facebook-0ea5e9?style=flat-square" alt="YouTube & Facebook" />
  <img src="https://img.shields.io/badge/Architecture-Self--Hosted%20%7C%20Low--RAM-10b981?style=flat-square" alt="Self-Hosted Low RAM" />
</p>

---

**KontenHub** adalah aplikasi manajemen operasional konten, penjadwalan publikasi video lintas platform (**YouTube** & **Facebook Page**), serta ruang kolaborasi tim manusia & agen AI — dibangun dengan **Node.js murni tanpa satu pun dependency npm** agar super ringan, hemat RAM, dan stabil berjalan di server kecil / SBC / Linux minimal — cukup dengan penyimpanan lokal, atau hubungkan ke NAS kalau videonya banyak.

---

## Daftar Isi

- [Fitur Utama](#-fitur-utama)
- [Arsitektur & Struktur Proyek](#-arsitektur--struktur-proyek)
- [Instalasi — Pilih Jalur Dulu](#-instalasi--pilih-jalur-dulu)
- [Setup Facebook Page](#-setup-facebook-page)
- [Setup YouTube Channel (OAuth 2.0)](#-setup-youtube-channel-oauth-20)
- [Setup Agen (AI Bot & Anggota Tim)](#-setup-agen-ai-bot--anggota-tim)
- [Integrasi Opsional (Telegram & AI Co-Manager)](#-integrasi-opsional-telegram--ai-co-manager)
- [Keamanan & Praktik Terbaik](#-keamanan--praktik-terbaik)
- [Pengujian Otomatis](#-pengujian-otomatis)

---

## Fitur Utama

### 1. Dashboard & Navigasi Ringkas (6 Menu Utama)
| Menu | Kemampuan Utama |
|---|---|
| **🏠 Dashboard** | Statistik cepat, alert job gagal / menunggu approval, indikator tim online (`● online`), aksi cepat, dan aktivitas terbaru. |
| **🎬 Konten** | Streaming preview video langsung dari NAS (HTTP Range), tag status kurasi (`Siap Tayang` / `Butuh Revisi` / `Arsip`), buat job **multi-target (FB + YT sekaligus)** + **AI Deskripsi/Caption/Hashtag** + **AI Thumbnail Generator (Frame Video / Gambar AI)**, **Slot Picker** anti-bentrok, **💡 Bank Konten & Riset Tren AI**, serta **Hub & Rekap Detail `📡 Channel & Page`**. |
| **📋 Jadwal** | Antrean FIFO otomatis dengan auto-retry jaringan, pencarian & filter target/status dinamis, edit job (+ AI Deskripsi & AI Thumbnail sebelum publish), alur **Draft → Pending Approval → Queued → Posted** (mendukung delegasi hak Approve ke agen pilihan), verifikasi pasca-posting, serta kalender WIB lintas bulan. |
| **💬 Kantor** | **UI Chat Tim modern** (sidebar channel + tombol `+ Channel`, bubble chat, quoted reply inline, composer sticky dengan `📎` lampiran Video/Job/Tugas, chip `@mention` dinamis + `@ai` yang selaras dengan peran agen), papan **Tugas** (+ bantuan **AI Deskripsi** sebelum post), **DM**, dan **Hub & Rekap Detail `👥 Tim & Agen`** (termasuk pengaturan izin **Approver** & **Self-Approve**). |
| **📊 Analitik** | Rekap views, likes, dan komentar per video YouTube & Facebook, plus panel baca & balas komentar langsung dari dashboard. |
| **⚙️ Pengaturan** | Status koneksi integrasi, pemakaian kuota AI harian, **☀️ Jadwal Briefing Pagi Otomatis (jam WIB bisa diatur sendiri)**, manajemen token/webhook agen, konfigurasi bot Telegram, dan Shared Knowledge / aturan brand. |

### 2. Rekap Detail Dinamis per Channel, Page, dan Agen
- **Per Channel YouTube & Page Facebook**: tambah, edit, atau arsipkan destinasi secara dinamis dari UI; klik kartu destinasi untuk melihat deskripsi, aturan CTA/hashtag/cadence, total video terpublish, akumulasi views/likes/komentar, daftar antrean aktif, dan slot kosong berikutnya.
- **Per Agen / Anggota Tim**: tambah akun baru, reset password, nonaktifkan akun (sesi langsung dicabut), generate Bearer token `kh_<user>_...`, atur webhook, dan lihat rekap performa (status online, channel tugas, statistik job/task, penggunaan AI, aktivitas terbaru).

### 3. Dirancang Hemat RAM & Aman
- **Zero npm dependencies**: 100% modul bawaan Node.js (`http`, `fs`, `crypto`, `fetch`, dll.).
- **Streaming upload**: unggah video besar ke YouTube (resumable 256 KB chunk) dan Facebook (`fs.openAsBlob`) tanpa memuat seluruh file ke memori.
- **Default-deny authentication**: seluruh endpoint API wajib sesi login cookie (`HttpOnly`, `SameSite=Lax`, `scrypt` password hash) atau `Authorization: Bearer kh_...`.
- **Auto cache-busting**: injeksi otomatis `?v=<sha256>` pada aset CSS/JS agar selalu segar di balik CDN/reverse proxy.

---

## Arsitektur & Struktur Proyek

```text
KontenHub/
├── server.js               # HTTP server, router, default-deny auth, static & video Range streaming
├── lib/
│   ├── config.js           # Path, loader & atomic writer .env (0600), fetch timeout, WIB helper
│   ├── auth.js             # User management (scrypt), sesi persisten, rate-limit, Bearer auth
│   ├── store.js            # Storage JSON di NAS: queue, destinations, agents, chat, tasks, meta
│   ├── schedule.js         # Slot Picker WIB, anti-bentrok slot (409), deteksi kemiripan tema
│   ├── integrations.js     # YouTube OAuth/upload/stats, Facebook Graph API, OmniRoute AI, Telegram
│   ├── telegram-bot.js     # Poller tombol inline Approve / Revisi Telegram
│   ├── ai-tools.js         # Riset tren Google Trends, Morning Brief, AI Copy & Hybrid Thumbnail
│   └── worker.js           # Worker antrean FIFO, auto-retry 2x, startup recovery & briefing harian
├── public/
│   ├── index.html          # Struktur UI 6 menu utama
│   ├── style.css           # Tema gelap modern + komponen chat & entity hub
│   └── app.js              # SPA client vanilla JS (tanpa build step)
├── assets/
│   └── banner.jpg          # Banner README
├── .env.example            # Template variabel environment (tanpa rahasia)
├── AGENT-GUIDE.md          # Panduan integrasi polling & system prompt untuk agen AI
└── test.js                 # Automated test suite (Node built-in test runner)
```

> Seluruh data aplikasi (antrean, destinasi, agen, chat, tugas) disimpan sebagai JSON di `<NAS_ROOT>/konten-hub/`, video final di `<NAS_ROOT>/videos/<seri>/`. Pindah jalur instalasi = pindahkan 2 folder ini + ubah `NAS_ROOT`.

---

## Instalasi — Pilih Jalur Dulu

KontenHub butuh 2 hal saja: **server aplikasi** (Node.js) dan **tempat menyimpan video + data**. Keduanya BOLEH digabung dalam 1 alat, BOLEH juga dipisah. **NAS itu opsional** — kalau belum punya NAS, pakai folder lokal di server yang sama.

> **Bingung mau mulai dari mana?** Tempel prompt siap pakai ini ke agen AI kamu (mis. Muse) dan biarkan agen yang menginstalkan KontenHub sampai selesai: **[PROMPT-INSTALASI.md](PROMPT-INSTALASI.md)**.

```text
                    ┌─────────────────────────────┐
                    │  Kamu / Agen AI (browser)    │
                    │  LAN, Tailscale, atau        │
                    │  Cloudflare Tunnel (opsional)│
                    └──────────────┬──────────────┘
                                   │
                    ┌──────────────▼──────────────┐
                    │  KontenHub (Node.js, :8090) │
                    │  Dashboard · Antrean · Kantor│
                    └──────┬──────────────┬───────┘
                           │              │
              ┌────────────▼──────┐  ┌────▼─────────────┐
              │ Penyimpanan lokal │  │ NAS terpisah     │
              │ (Jalur B)         │  │ (Jalur A / C)    │
              └───────────────────┘  └──────────────────┘
```

### Tabel pilih jalur

| Jalur | Bentuk | Cocok untuk | Yang dibutuhkan |
|---|---|---|---|
| **B — 1 alat (PALING MUDAH) ⭐** | 1 mesin = server + penyimpanan lokal | Pemula / baru mau coba | Node.js 24+ saja |
| **A — 2 alat** | STB = NAS, pmOS = server | Produksi / pemakaian berat (setup yang dipakai penulis) | STB + HP/server pmOS + jaringan lokal |
| **C — Server + NAS apa pun** | Server + NAS pabrikan / share lain | Sudah punya NAS | Server + NAS yang bisa di-mount |

> **Mulai dari Jalur B kalau baru pertama kali.** Pindah ke Jalur A/C belakangan tinggal memindahkan folder data + mengubah `NAS_ROOT` — tidak perlu install ulang.

---

### Jalur B — 1 Alat (Paling Mudah) ⭐

Satu mesin apa pun (PC, laptop, STB, VPS, SBC) menjalankan KontenHub dan menyimpan video/data di folder lokal. **Tanpa NAS, tanpa SMB, tanpa Tailscale, tanpa Cloudflare.**

**Yang wajib:** Node.js v24+ saja.

1. **Install Node.js 24+** (sesuaikan dengan OS kamu — paket bawaan distro, `nvm`, atau installer resmi nodejs.org). Cek:
   ```bash
   node --version
   ```
   Harus v24 ke atas (aplikasi memakai `fetch`, `fs.openAsBlob`, dan `node:test` bawaan Node 24).

2. **Clone repository**
   ```bash
   git clone https://github.com/androbuddiesgit/KontenHub.git
   cd KontenHub
   ```

3. **Siapkan folder data lokal**
   ```bash
   mkdir -p /opt/konten-hub/data
   ```
   Boleh di mana saja — contoh di atas memakai `/opt/konten-hub/data`.

4. **Siapkan file `.env` (hak akses `600`)**
   ```bash
   cp .env.example .env
   chmod 600 .env
   ```
   Edit `.env` — yang wajib diisi untuk Jalur B hanya ini:
   ```env
   PORT=8090
   NAS_ROOT=/opt/konten-hub/data
   ```
   Semua key lain (Facebook, YouTube, AI, Telegram) boleh kosong dulu — diisi belakangan saat setup masing-masing (lihat bagian Setup di bawah).

5. **Buat akun Owner pertama (`users.json`)**
   Buat file `users.json` (hak akses `600`) di direktori aplikasi dengan akun owner awal (`yogi` sebagai owner default untuk kontrol administratif, atau ubah sesuai kebutuhan):
   ```bash
   node -e "
   const fs=require('fs'), crypto=require('crypto');
   const salt=crypto.randomBytes(16).toString('hex');
   const hash='scrypt:' + salt + ':' + crypto.scryptSync('GANTI_PASSWORD_KUAT', salt, 64).toString('hex');
   fs.writeFileSync('users.json', JSON.stringify({ yogi: { hash, role: 'owner' } }, null, 2), { mode: 0o600 });
   console.log('users.json created');
   "
   ```
   > **Catatan:** Jangan pernah commit `.env`, `users.json`, atau `sessions.json` ke Git (semuanya sudah diblokir di `.gitignore`).

6. **Jalankan server**
   ```bash
   node server.js
   ```
   Dashboard akan tersedia di `http://localhost:8090` (atau `http://<IP-server>:8090` dari mesin lain).

7. **(Opsional) Jalankan sebagai service — contoh Systemd (Linux)**
   ```ini
   [Unit]
   Description=KontenHub Content Management App
   After=network-online.target

   [Service]
   Type=simple
   WorkingDirectory=/opt/konten-hub
   ExecStart=/usr/bin/node /opt/konten-hub/server.js
   Restart=always
   RestartSec=5
   Environment=NODE_ENV=production

   [Install]
   WantedBy=multi-user.target
   ```
   Sesuaikan `WorkingDirectory`, `ExecStart` (cek path Node dengan `which node`), dan lokasi clone kamu. Lalu:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now konten-hub.service
   ```

---

### Jalur A — 2 Alat: STB = NAS + pmOS = Server

Ini setup produksi yang dipakai penulis sehari-hari: **STB B860H (Armbian) sebagai NAS** + **Redmi 4X (postmarketOS) sebagai server KontenHub**. Video dan data tinggal di NAS; server hanya menjalankan aplikasi.

#### Alat 1 — STB B860H (NAS)

1. **Siapkan penyimpanan.** Di setup penulis: flashdisk 32 GB, format ext4, di-mount di `/mnt/nas`. (Sesuaikan kapasitas & mount point dengan STB kamu.)
2. **Install & aktifkan Samba**, buat user `nas`, dan bagikan folder `/mnt/nas` sebagai share bernama `nas`. Contoh minimal `/etc/samba/smb.conf`:
   ```ini
   [nas]
      path = /mnt/nas
      browseable = yes
      writable = yes
      valid users = nas
   ```
   Lalu buat password user Samba (`smbpasswd -a nas`) dan restart service Samba. (Sesuaikan dengan distro STB kamu.)
3. **Uji dari mesin lain** — harus bisa masuk dan melihat isi folder:
   ```bash
   smbclient //192.168.88.4/nas -U nas
   ```
   Ganti IP dengan IP STB kamu.
4. **(Opsional) Filebrowser** untuk kelola file lewat browser — di setup penulis berjalan di port 8080.

#### Alat 2 — pmOS Redmi 4X (server KontenHub)

1. **Install Node.js 24+.** Di postmarketOS, Node.js 24 tersedia lewat paket bawaan distro (di alat penulis sudah terpasang v24.22.1). Cek: `node --version`.
2. **Clone repository** (di setup penulis: `/root/konten-hub`).
   ```bash
   git clone https://github.com/androbuddiesgit/KontenHub.git /root/konten-hub
   cd /root/konten-hub
   ```
3. **Mount NAS** — tambahkan ke `/etc/fstab` (sesuaikan IP STB dan kredensial):
   ```fstab
   //192.168.88.4/nas /mnt/nas cifs credentials=/root/.nas-credentials,vers=3.0,nofail,x-systemd.automount 0 0
   ```
   Buat `/root/.nas-credentials` (hak akses `600`) berisi:
   ```text
   username=nas
   password=<PASSWORD_USER_NAS>
   ```
   Lalu:
   ```bash
   mount -a
   ls /mnt/nas
   ```
   Harus menampilkan isi NAS (folder `videos`, `konten-hub`).
4. **Siapkan `.env` dan `users.json`** — sama seperti Jalur B langkah 4–5, tapi:
   ```env
   PORT=8090
   NAS_ROOT=/mnt/nas
   ```
5. **Systemd service** `/etc/systemd/system/konten-hub.service` (contoh dari setup penulis — sesuaikan path Node & folder clone kamu):
   ```ini
   [Unit]
   Description=KontenHub content-management app
   After=network-online.target mnt-nas.mount
   Wants=network-online.target

   [Service]
   Type=simple
   User=root
   WorkingDirectory=/root/konten-hub
   ExecStart=/usr/sbin/node /root/konten-hub/server.js
   Restart=on-failure
   RestartSec=5

   [Install]
   WantedBy=multi-user.target
   ```
   Lalu:
   ```bash
   systemctl daemon-reload
   systemctl enable --now konten-hub.service
   systemctl status konten-hub.service
   ```
   > `After=mnt-nas.mount` memastikan service baru jalan setelah NAS ter-mount. Tanpa ini, server bisa start duluan lalu gagal membaca video.
6. **Buka dashboard:** `http://<IP-server>:8090` (di setup penulis via Tailscale `100.71.126.118:8090`).

---

### Jalur C — Server + NAS Apa Pun

Sama seperti **Jalur B** untuk servernya, ditambah mount NAS seperti **Jalur A langkah 3** — ganti alamat share dengan NAS kamu (NAS pabrikan, folder share Windows/Linux, dsb.). Isi `NAS_ROOT` dengan path mount-nya. Tidak ada yang spesifik ke STB/pmOS di jalur ini.

---

### File `.env` & `NAS_ROOT` — Penjelasan Singkat

- `NAS_ROOT` = folder akar penyimpanan KontenHub. Di dalamnya aplikasi memakai 2 subfolder: `konten-hub/` (data: antrean, destinasi, agen, chat, tugas) dan `videos/` (video final per seri).
- Jalur B: `NAS_ROOT=/opt/konten-hub/data` (folder lokal).
- Jalur A/C: `NAS_ROOT=/mnt/nas` (path mount NAS).
- **Pindah jalur = pindahkan isi folder data, ubah `NAS_ROOT`, restart server.** Tidak perlu install ulang.

---

### Opsional — Boleh Dilewati

| Komponen | Kalau dipasang | Kalau dilewati |
|---|---|---|
| **OmniRoute (otak AI)** | AI caption, `@ai` Co-Manager, riset tren, morning brief jalan | Posting manual, jadwal, dan antrean tetap jalan normal. Isi `OMNIROUTE_BASE_URL`, `OMNIROUTE_API_KEY`, `AI_MODEL` di `.env` (endpoint OpenAI-compatible; di setup penulis: OmniRoute di port 20128). Detail: [Integrasi Opsional](#-integrasi-opsional-telegram--ai-co-manager). |
| **Telegram bot** | Notifikasi + tombol Approve / Revisi dari Telegram | Approval tetap bisa lewat dashboard web. Isi `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`. |
| **Cloudflare Tunnel** | Dashboard & NAS bisa diakses dari internet lewat domain sendiri | Akses hanya dari LAN / Tailscale. |
| **Tailscale** | Akses antar alat dari mana saja + polling agen aman dari Bot Fight Mode | Cukup LAN kalau semua alat satu jaringan. |
| **Blogger** | Posting artikel ke Blogger | Tidak ada efek ke YouTube/Facebook. Isi `BLOGGER_REFRESH_TOKEN` + `BLOGGER_BLOG_ID` di `.env`. |
| **Google Drive (fallback)** | Video diambil dari Drive kalau tidak ada di NAS/lokal | Video wajib ada di NAS/lokal. Isi `DRIVE_MANIFEST_PATH`, `DRIVE_REFRESH_TOKEN`, `DRIVE_CLIENT_ID`, `DRIVE_CLIENT_SECRET` di `.env`. |

---

### Checklist Verifikasi Akhir

- [ ] `node --version` ≥ v24.
- [ ] Server jalan: buka `http://<IP-server>:8090`, halaman login muncul.
- [ ] Login owner berhasil.
- [ ] Penyimpanan terbaca: taruh 1 video test di folder `videos/` (Jalur B: folder lokal; Jalur A/C: NAS) — muncul di menu Konten.
- [ ] Buat 1 job test (status `pending_approval`) — antrean tampil di Jadwal.
- [ ] (Jalur A/C) `ls /mnt/nas` dari server menampilkan isi NAS; restart server lalu cek mount tetap ada.
- [ ] (Opsional) Telegram / OmniRoute terhubung — cek status di menu Pengaturan.

---

### Troubleshooting

1. **Video gagal diposting, log menyebut `EACCES` / permission denied** — File video di NAS kemungkinan milik `root:root` mode `640` (mis. habis di-`scp` sebagai root), sedangkan server membaca NAS sebagai user `nas`. Perbaiki: `chmod 644 <file>` (atau `chown nas:nas <file>`), lalu retry job. Aturan: setiap file baru yang di-copy ke NAS harus `644` / milik `nas`.
2. **Mount SMB gagal / `/mnt/nas` kosong** — Cek STB menyala & Samba jalan; cek user `nas` dan isi `/root/.nas-credentials`; cek IP STB di `/etc/fstab`; lalu `mount -a` dan `systemctl status mnt-nas.mount`.
3. **Dashboard tidak bisa dibuka** — Cek service: `systemctl status konten-hub` (atau jalankan manual `node server.js` untuk melihat error). Cek `PORT` di `.env` tidak bentrok: `ss -tlnp | grep 8090`.
4. **Login owner gagal** — Cek `users.json` ada dan berizin `600`, dan password yang dipakai sama dengan yang di-hash saat pembuatan. Buat ulang `users.json` (Jalur B langkah 5) kalau perlu.
5. **Agen AI selalu offline** — Agen tampil `● online` hanya bila polling `GET /api/agent/inbox` dengan Bearer token berhasil dalam 5 menit terakhir. Cek token, URL server (pakai IP LAN/Tailscale, bukan domain Cloudflare — bisa kena Bot Fight Mode), dan cron polling 3 menit. Detail: [AGENT-GUIDE.md](AGENT-GUIDE.md).

---

## Setup Facebook Page

KontenHub dapat mengelola **satu atau banyak Facebook Page** secara dinamis lewat Graph API.

### Langkah 1 — Siapkan Page ID & Page Access Token
1. Buka **[Meta for Developers](https://developers.facebook.com/)** → pilih atau buat **App** (tipe *Business*).
2. Tambahkan produk **Facebook Login for Business** / **Graph API Explorer**.
3. Pastikan izin (*permissions*) berikut aktif saat generate token:
   - `pages_show_list` — daftar Page yang Anda kelola
   - `pages_manage_posts` — publikasi video/reels/post ke Page
   - `pages_read_engagement` — membaca statistik views, likes, dan komentar
   - `pages_manage_engagement` — membalas komentar dari dashboard KontenHub
4. Tukar *Short-Lived User Token* menjadi **Long-Lived Page Access Token** (*Never-Expiring* jika diperoleh lewat System User / Long-Lived User Token).
5. Catat **Facebook Page ID** (berupa angka, dapat dilihat di halaman *About → Page Transparency* atau `GET /me/accounts`).

### Langkah 2 — Tambahkan Page ke KontenHub (via UI)
1. Login sebagai **Owner**, buka menu **`🎬 Konten` → sub-tab `📡 Channel & Page`**.
2. Klik **`+ Tambah Page / Channel`**.
3. Pilih platform **`Facebook Page`**, lalu isi:
   - **Slug / ID Destinasi** (contoh: `brandbaru` → ID menjadi `fb-brandbaru`)
   - **Nama Tampilan**, **Bahasa**, **Folder NAS** (opsional)
   - **Facebook Page ID** (angka)
   - **Page Access Token** (`EAA...`) — otomatis ditulis aman ke `.env` (`0600`) dengan key `FB_<SLUG>_PAGE_TOKEN`, **tidak pernah disimpan ke NAS atau dikembalikan lewat API GET**.
   - **Cadence / Jam Tayang**, **CTA**, **Hashtag**, dan **Aturan Konten**.
4. Klik **Simpan**. Page langsung aktif di **Buat Job**, **Jadwal**, **Analitik**, dan memiliki halaman **Rekap Detail** sendiri.

---

## Setup YouTube Channel (OAuth 2.0)

Seluruh YouTube Channel (utama maupun tambahan) memakai **satu pasang** `YT_CLIENT_ID` & `YT_CLIENT_SECRET` yang sama; masing-masing channel menyimpan `refresh_token` sendiri di `.env`.

### Langkah 1 — Konfigurasi Google Cloud Console (Sekali Saja)
1. Buka **[Google Cloud Console](https://console.cloud.google.com/)** → buat/pilih proyek.
2. Buka **APIs & Services → Library**, cari dan aktifkan **YouTube Data API v3**.
3. Buka **APIs & Services → OAuth consent screen**:
   - Pilih tipe **External** (atau *Internal* jika Google Workspace).
   - Tambahkan **Test Users** berupa akun Google yang memiliki/mengelola channel YouTube Anda (wajib jika status app masih *Testing*).
   - Tambahkan scope:
     - `https://www.googleapis.com/auth/youtube.upload`
     - `https://www.googleapis.com/auth/youtube.force-ssl`
     - `https://www.googleapis.com/auth/youtube.readonly`
4. Buka **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Pilih tipe **Web application** (atau **Desktop app**).
   - Pada **Authorized redirect URIs**, tambahkan:
     ```text
     http://localhost
     ```
5. Salin **Client ID** dan **Client Secret** ke file `.env` di server:
   ```env
   YT_CLIENT_ID=<YOUR_GOOGLE_CLIENT_ID>.apps.googleusercontent.com
   YT_CLIENT_SECRET=<YOUR_GOOGLE_CLIENT_SECRET>
   ```
   Lalu restart server KontenHub.

### Langkah 2 — Tambahkan & Hubungkan Channel YouTube (via UI)
1. Buka **`🎬 Konten` → `📡 Channel & Page`** → klik **`+ Tambah Page / Channel`**.
2. Pilih platform **`YouTube Channel`**, isi **Slug** (mis. `channelbaru` → ID menjadi `yt-channelbaru`), **Nama**, **Default Privacy** (`public` / `unlisted` / `private`), **Bahasa**, **Cadence**, **CTA**, **Hashtag**, lalu **Simpan**.
3. Buka kartu channel yang baru dibuat → klik **`🔗 Hubungkan OAuth YT`**.
4. Buka link otorisasi Google yang muncul, pilih akun & **Channel YouTube** yang diinginkan, lalu klik **Allow**.
5. Browser akan diarahkan ke `http://localhost/?code=4/0A...` (halaman gagal termuat di localhost adalah normal) — salin nilai parameter **`code`** dari address bar, tempelkan ke kotak kode OAuth di KontenHub, lalu klik **Tukar Kode**.
6. KontenHub otomatis menukar kode menjadi `refresh_token` dan menyimpannya aman ke `.env` (`YT_<SLUG>_REFRESH_TOKEN`). Channel siap dipakai untuk upload video, thumbnail custom, analitik, dan baca/balas komentar!

---

## Setup Agen (AI Bot & Anggota Tim)

KontenHub mendukung kolaborasi antara **anggota tim manusia** dan **agen AI otonom** melalui sistem akun terpadu, **Bearer Token**, dan endpoint **`GET /api/agent/inbox`**.

### Langkah 1 — Tambah Agen Baru dari UI
1. Login sebagai **Owner**, buka menu **`💬 Kantor` → sub-tab `👥 Tim & Agen`**.
2. Klik **`+ Tambah Agen`**, lalu isi:
   - **Username** (huruf kecil, contoh: `kurator`, `editor`, `bot_analis`)
   - **Password awal** (di-hash aman menggunakan `scrypt`)
   - **Role** (`agent` / `editor` / `reviewer`), **Nama Tampilan**, **Bio**, **Channel Tugas**, serta opsi hak akses:
     - **`👑 Full Akses Kontrol Penuh KontenHub`** — memberikan kontrol penuh setara Owner atas seluruh pengaturan, tambah/edit Page FB & Channel YT + OAuth, kelola agen/token/webhook, Telegram, model & jadwal briefing AI, shared knowledge, channel chat, serta approval penuh (dengan proteksi *anti-lockout* agar akun owner utama tidak dapat dinonaktifkan agen).
     - **`✅ Boleh Review & Approve Konten`** — memberi akses membaca `pending_approvals`, merevisi, dan menyetujui konten sebelum publish.
     - **`⚡ Boleh Self-Approve`** — opsional; jika dimatikan, agen hanya bisa menyetujui konten agen lain (*4-eyes*).
3. Klik **Simpan**. Agen langsung dapat login ke dashboard web dan otomatis tersedia di chip **`@mention`** Chat Tim serta daftar assignee Tugas.

### Langkah 2 — Buat Bearer Token untuk Agen Otomatis / Script
1. Klik kartu agen di **`Kantor → 👥 Tim & Agen`** (atau lewat **`⚙️ Pengaturan → Integrasi Agen`**).
2. Klik **`🔑 Buat Token`** untuk men-generate Bearer Token permanen berformat `kh_<username>_...`.
3. Token disimpan di `.env` (`AGENT_TOKEN_<USERNAME>`) dan **hanya ditampilkan sekali** — salin ke environment agen Anda.

### Langkah 3 — Hubungkan Agen via Cron Polling Ringan (Disarankan)
Agar agen selalu tampil **`● online`** (request terautentikasi < 5 menit) sekaligus **hemat token LLM**, jalankan polling ringan tiap **3 menit** ke `GET /api/agent/inbox` dan hanya bangunkan LLM bila `has_work === true`:

```bash
#!/usr/bin/env bash
set -euo pipefail

RESP=$(curl -sS --max-time 10 \
  -H "Authorization: Bearer ${AGENT_TOKEN}" \
  "${KONTENHUB_URL}/api/agent/inbox")

HAS_WORK=$(node -e "const d=JSON.parse(process.argv[1]); console.log(d.has_work ? '1' : '0');" "$RESP")

if [ "$HAS_WORK" = "1" ]; then
  # Teruskan JSON $RESP sebagai konteks ke runner agen AI Anda
  echo "$RESP"
fi
```

Contoh cron (`crontab -e`):
```cron
*/3 * * * * KONTENHUB_URL=http://<SERVER_IP>:8090 AGENT_TOKEN=kh_kurator_xxx /usr/local/bin/kontenhub-poll.sh >> /tmp/kh-agent.log 2>&1
```

> **Anti-Loop & Approval Guardrail:**
> - Setelah memproses chat/DM, agen wajib memanggil `POST /api/discussions/<channel>/read` dan `POST /api/office/messages/<id>/ack`.
> - Saat membuat job lewat `POST /api/queue`, gunakan `"initial_status": "pending_approval"` agar owner dapat mereview sebelum video tayang ke publik.
> - Lihat panduan prompt & daftar lengkap endpoint agen di [AGENT-GUIDE.md](AGENT-GUIDE.md).
> - Jika agen memiliki listener HTTP sendiri, Anda juga dapat mengisi **Webhook URL** pada detail agen untuk notifikasi real-time.

### Supaya Agen Tetap Online Terus (Studi Kasus: Vigay)

Agen tampil **`● online`** di KontenHub bila ada request terautentikasi dalam **5 menit terakhir**. Kuncinya: **cron polling ringan** — bukan browser yang dibiarkan terbuka.

**Cara kerjanya:**
1. Cron di host yang selalu nyala memanggil `GET /api/agent/inbox` dengan Bearer token agen **tiap 3 menit**.
2. Polling hanya mengecek field `has_work`. Kalau `false`, berhenti di situ — LLM **tidak** dibangunkan (hemat token). Kalau `true`, baru LLM bangun dan memproses inbox: DM, diskusi yang belum dibaca, task aktif, dan revision job.
3. Setelah memproses, agen wajib **ACK DM** dan **tandai diskusi dibaca** (`POST /api/office/messages/<id>/ack`, `POST /api/discussions/<channel>/read`). Maksimal **2 balasan beruntun** per thread tanpa ada pesan baru dari owner.

**Syarat:** cron harus jalan di host yang **selalu nyala** (server, VPS, atau laptop yang tidak dimatikan) — bukan di browser, karena browser bisa ditutup sewaktu-waktu. Token agen simpan dengan mode `600` (contoh: `~/.config/kontenhub/token`) dan **jangan pernah ditampilkan atau dibagikan**.

**Contoh cron 3 menit** (`crontab -e`) + script poll minimal:

```bash
#!/usr/bin/env bash
# /usr/local/bin/kontenhub-poll-minimal.sh
set -euo pipefail

RESP=$(curl -sS --max-time 10 \
  -H "Authorization: Bearer ${AGENT_TOKEN}" \
  "${KONTENHUB_URL}/api/agent/inbox")

HAS_WORK=$(node -e "const d=JSON.parse(process.argv[1]); console.log(d.has_work ? '1' : '0');" "$RESP")
[ "$HAS_WORK" = "1" ] || exit 0

# Ada kerjaan → teruskan JSON $RESP sebagai konteks ke runner agen AI Anda
echo "$RESP"
```

```cron
*/3 * * * * KONTENHUB_URL=http://<SERVER_IP>:8090 AGENT_TOKEN=kh_agen_xxx /usr/local/bin/kontenhub-poll-minimal.sh >> /tmp/kh-agent.log 2>&1
```

> **Yang TIDAK membuat agen tetap online:** sekadar login lewat browser lalu menutup browsernya. Tanpa cron polling, `last_seen` agen akan basi dan agen tampil offline — walaupun akunnya masih aktif.

> **📋 Studi kasus: Vigay, 8 Des 2026**
> Vigay adalah agen Muse kedua yang berjalan di profil HP terpisah. Pada 8 Des 2026 sekitar **03:01 WIB**, user menutup Chrome di laptop — tapi `last_seen` Vigay tetap segar di **03:12:01 WIB**. Yang membuatnya tetap tampil online adalah cron polling `kontenhub-poll-vigay` tiap 3 menit yang berjalan di background, bukan browser. Selama cron-nya jalan, agen tetap `● online` dan bisa menerima DM/tugas kapan saja — bahkan saat semua browser sudah ditutup.

---

## Integrasi Opsional (Telegram & AI Co-Manager)

### Telegram Bot (Notifikasi & Approval Inline)
1. Buat bot lewat `@BotFather` untuk mendapatkan `TELEGRAM_BOT_TOKEN`, dan catat `TELEGRAM_CHAT_ID` pribadi owner.
2. Masukkan lewat **`⚙️ Pengaturan → Notifikasi Telegram`** (atau langsung di `.env`).
3. Saat ada job `pending_approval`, KontenHub mengirim notifikasi Telegram lengkap dengan tombol inline **✅ Approve** dan **✏️ Minta Revisi** (terverifikasi ketat hanya menerima input dari `TELEGRAM_CHAT_ID` owner).

### AI Co-Manager (`@ai`)
1. Isi `OMNIROUTE_BASE_URL` (endpoint OpenAI-compatible), `OMNIROUTE_API_KEY`, `AI_MODEL`, dan `AI_FALLBACK_MODEL` di `.env`.
2. Di **`Kantor → 💬 Chat Tim`**, cukup mention **`@ai`** untuk berdiskusi langsung; AI Co-Manager juga mendukung auto-caption, review job, saran balasan komentar, dan ringkasan harian dengan kuota harian serta *circuit breaker* otomatis.

---

## Keamanan & Praktik Terbaik

- Simpan `.env`, `users.json`, dan `sessions.json` hanya di server dengan izin **`chmod 600`**.
- Jangan pernah menyimpan token/secret di folder NAS yang dibagikan lewat SMB/CIFS.
- Gunakan koneksi HTTPS (misalnya via Cloudflare Tunnel / Nginx Reverse Proxy) untuk akses browser publik, dan gunakan IP LAN / VPN (Tailscale/WireGuard) untuk koneksi polling agen AI agar terhindar dari tantangan Bot Fight Mode CDN.

---

## Pengujian Otomatis

Seluruh fitur inti (auth, queue, multi-target, slot picker, diskusi, tugas, destinasi dinamis, agen dinamis, dan proteksi RBAC) diuji menggunakan test runner bawaan Node.js di folder sementara yang terisolasi:

```bash
node --test test.js
```
