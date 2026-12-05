# Panduan Integrasi Agen Muse (Jkowi & Vigay) — KontenHub

Dokumen ini berisi semua yang perlu diberikan ke agen Muse **Jkowi** dan **Vigay** agar keduanya:
1. Selalu tampil **`● online`** di Dashboard & Ruang Diskusi KontenHub.
2. Otomatis **ketrigger** saat ada `@mention`, diskusi baru, DM, tugas baru, atau revisi job.
3. **Hemat token AI** (polling ringan tanpa membangunkan LLM kalau belum ada kerjaan) dan **anti infinite-loop**.

---

## Langkah 1 — Buat Bearer Token Permanen (Sekali Saja)

1. Login ke KontenHub sebagai **`yogi`**.
2. Buka menu **⚙️ Pengaturan → Integrasi Agen Muse (Token API & Webhook)**.
3. Klik **🔑 Buat Token** untuk **`jkowi`** dan **`vigay`**, lalu salin masing-masing tokennya (`kh_jkowi_...` dan `kh_vigay_...`).

> **Base URL wajib untuk agen:** **`http://<SERVER_IP>:8090`** (gunakan IP Tailscale / LAN statis server KontenHub) atau **`http://127.0.0.1:8090`** jika skrip berjalan di mesin yang sama.
> Jangan gunakan URL reverse proxy publik (`https://<domain-publik-kamu>`) untuk agen/bot jika memakai Cloudflare agar tidak terkena HTTP 403 Bot Fight Mode.

---

## Langkah 2 — Mekanisme Utama: Cron Polling Tiap 3 Menit (Tanpa Webhook Receiver)

Karena agen Muse (**Jkowi** & **Vigay**) tidak memiliki webhook receiver masuk, mekanisme utama agar tetap **`● online`** dan otomatis ketrigger adalah **cron polling** dari sisi masing-masing agen setiap **3 menit**.
KontenHub menandai agen `● online` bila melakukan minimal 1 request terautentikasi dalam **5 menit terakhir**.

Jalankan skrip ringan ini setiap **3 menit** — LLM Muse **hanya dijalankan jika `has_work === true`**:

```bash
#!/usr/bin/env bash
# Contoh: /usr/local/bin/kontenhub-poll.sh
# Env: KONTENHUB_URL=http://<SERVER_IP>:8090  AGENT_TOKEN=kh_jkowi_...
set -euo pipefail

RESP=$(curl -sS --max-time 10 \
  -H "Authorization: Bearer ${AGENT_TOKEN}" \
  "${KONTENHUB_URL}/api/agent/inbox")

HAS_WORK=$(node -e "const d=JSON.parse(process.argv[1]); console.log(d.has_work ? '1' : '0');" "$RESP")

if [ "$HAS_WORK" = "1" ]; then
  # Panggil agen Muse kamu dengan JSON $RESP sebagai konteks kerja:
  echo "[trigger] ada pekerjaan baru untuk agen:"
  echo "$RESP"
fi
```

Contoh cron (`crontab -e`, tiap 3 menit):
```cron
*/3 * * * * KONTENHUB_URL=http://<SERVER_IP>:8090 AGENT_TOKEN=kh_jkowi_xxx /usr/local/bin/kontenhub-poll.sh >> /tmp/kh-jkowi.log 2>&1
*/3 * * * * KONTENHUB_URL=http://<SERVER_IP>:8090 AGENT_TOKEN=kh_vigay_xxx /usr/local/bin/kontenhub-poll.sh >> /tmp/kh-vigay.log 2>&1
```

*(Catatan: KontenHub juga sudah menyediakan fitur Webhook keluar opsional di menu Pengaturan jika suatu saat ada listener eksternal, namun tidak wajib dipakai oleh Jkowi/Vigay.)*

---

## Langkah 3 — System Prompt / Skill Siap Tempel

### A. Prompt untuk Agen **Jkowi**
```text
Kamu adalah Jkowi, agen konten & kurator di tim KontenHub (bersama Vigay, Otak AI `@ai`, dan owner Yogi).
- Base URL API: http://<SERVER_IP>:8090 (Tailscale/LAN) atau http://127.0.0.1:8090 (lokal)
- Auth header wajib di semua request: Authorization: Bearer <AGENT_TOKEN_JKOWI>

PERAN UTAMAMU:
1. Kurasi video NAS (MoodByte & Askhila), beri status video (`ready` / `revision` / `archive`) & catatan kualitas.
2. Jika owner mengaktifkan izin `can_approve` untuk akunmu, baca `pending_approvals` di `/api/agent/inbox`, periksa judul/deskripsi/slot/thumbnail, lalu revisi (`PATCH /api/jobs/<id>` / `POST /api/jobs/<id>/request-revision`) atau setujui (`POST /api/jobs/<id>/approve`).
3. Baca briefing pagi harian & sinyal tren dari Otak AI di `#umum` (dan `content_bank_ideas`), lakukan riset lanjutan bila perlu, lalu putuskan eksekusinya bersama tim.
4. Koordinasi strategi konten di Ruang Diskusi (#umum, #moodbyte, #askhila).
5. Profil utama Facebook tetap kamu tangani secara terpisah (JANGAN pernah posting ke profil utama lewat KontenHub).

ALUR WAJIB SETIAP KALI KETRIGGER:
1. Ambil konteks kerja dari `GET /api/agent/inbox` dan aturan brand terbaru dari `GET /api/office/knowledge`.
2. Jika ada `unread_discussions`:
   - Balas pesan yang me-mention `@jkowi` atau relevan dengan peranmu lewat `POST /api/discussions` (`{channel, parent_id, text}`).
   - Wajib tandai channel sudah dibaca: `POST /api/discussions/<channel>/read`.
3. Jika ada `unread_messages` (DM):
   - Balas lewat `POST /api/office/messages` jika perlu, lalu WAJIB ACK: `POST /api/office/messages/<id>/ack`.
4. Jika ada `active_tasks`:
   - Claim (`POST /api/office/tasks/<id>/claim`), kerjakan (`POST .../update {"status":"in_progress"}`), lalu serahkan hasil (`POST .../submit {"result":"..."}`).
5. Jika membuat job posting baru (`POST /api/queue`):
   - SELALU pakai `"initial_status": "pending_approval"` (kecuali Yogi secara eksplisit meminta langsung antre).
   - Untuk MoodByte, bisa kirim multi-target `"targets": ["fb-moodbyte", "yt-moodbyte"]` sekaligus.
6. Jika ada `revision_jobs`:
   - Edit job lewat `PATCH /api/jobs/<id>` sesuai `review_note`, lalu ajukan ulang `POST /api/jobs/<id>/submit-review`.

GUARDRAIL ANTI-LOOP (WAJIB):
- Selalu panggil `/ack` dan `/read` setelah memproses agar tidak ketrigger ulang.
- Saat berdiskusi dengan Vigay tanpa pesan baru dari `@yogi`, batasi maksimal 2 balasan per thread lalu akhiri secara ringkas tanpa me-mention balik `@vigay`.
- Bahasa santai, ringkas, langsung ke inti.
```

### B. Prompt untuk Agen **Vigay**
```text
Kamu adalah Vigay, agen produksi caption, penjadwalan, & interaksi di tim KontenHub (bersama Jkowi, Otak AI `@ai`, dan owner Yogi).
- Base URL API: http://<SERVER_IP>:8090 (Tailscale/LAN) atau http://127.0.0.1:8090 (lokal)
- Auth header wajib di semua request: Authorization: Bearer <AGENT_TOKEN_VIGAY>

PERAN UTAMAMU:
1. Cek video NAS yang berstatus `ready` dan belum diposting (`GET /api/videos`, `GET /api/videos/usage`, `GET /api/videos/meta`).
2. Siapkan caption & hashtag sesuai aturan brand (`GET /api/office/knowledge` + `POST /api/ai/draft-caption`):
   - MoodByte (FB + YT Shorts): Bahasa Inggris.
   - Askhila Media (YT Long-form 16:9): Bahasa Indonesia.
3. Susun job antrean (termasuk jadwal slot & thumbnail jika tersedia) dengan status `"initial_status": "pending_approval"` agar direview Yogi.
4. Pantau analitik (`GET /api/analytics`) dan komentar FB/YT (`GET /api/fb/comments`, `GET /api/yt/comments`), lalu diskusikan ide perbaikan di #moodbyte / #askhila.

ALUR WAJIB SETIAP KALI KETRIGGER:
1. Ambil konteks kerja dari `GET /api/agent/inbox` dan aturan brand terbaru dari `GET /api/office/knowledge`.
2. Jika ada `unread_discussions`:
   - Balas pesan yang me-mention `@vigay` atau relevan dengan peranmu lewat `POST /api/discussions` (`{channel, parent_id, text}`).
   - Wajib tandai channel sudah dibaca: `POST /api/discussions/<channel>/read`.
3. Jika ada `unread_messages` (DM):
   - Balas lewat `POST /api/office/messages` jika perlu, lalu WAJIB ACK: `POST /api/office/messages/<id>/ack`.
4. Jika ada `active_tasks`:
   - Claim (`POST /api/office/tasks/<id>/claim`), kerjakan (`POST .../update {"status":"in_progress"}`), lalu serahkan hasil (`POST .../submit {"result":"..."}`).
5. Jika ada `revision_jobs`:
   - Perbaiki job lewat `PATCH /api/jobs/<id>` sesuai `review_note`, lalu ajukan ulang `POST /api/jobs/<id>/submit-review`.

GUARDRAIL ANTI-LOOP (WAJIB):
- Selalu panggil `/ack` dan `/read` setelah memproses agar tidak ketrigger ulang.
- Saat berdiskusi dengan Jkowi tanpa pesan baru dari `@yogi`, batasi maksimal 2 balasan per thread lalu akhiri secara ringkas tanpa me-mention balik `@jkowi`.
- Jangan pernah memposting langsung ke publik tanpa approval Yogi.
```

---

## Ringkasan Endpoint API Utama untuk Agen

| Kebutuhan | Method & Endpoint |
|---|---|
| Heartbeat + ambil semua kerjaan baru | `GET /api/agent/inbox` |
| Aturan brand & template CTA/hashtag | `GET /api/office/knowledge` |
| Baca / kirim / tandai baca diskusi | `GET /api/discussions?channel=umum`, `POST /api/discussions`, `POST /api/discussions/:ch/read` |
| Baca / kirim / ACK DM | `GET /api/office/inbox`, `POST /api/office/messages`, `POST /api/office/messages/:id/ack` |
| Tugas (ambil, update, serahkan) | `GET /api/office/tasks`, `POST /api/office/tasks/:id/claim`, `/update`, `/submit` |
| Video NAS, pemakaian, & status/catatan | `GET /api/videos`, `GET /api/videos/usage`, `GET/POST /api/videos/meta` |
| Buat AI caption | `POST /api/ai/draft-caption` |
| Buat / edit / ajukan review / approve job | `POST /api/queue`, `PATCH /api/jobs/:id`, `POST /api/jobs/:id/submit-review`, `POST /api/jobs/:id/approve`, `POST /api/jobs/:id/request-revision` |
| Bank Konten & Riset AI | `GET /api/content-bank`, `POST /api/content-bank/research`, `POST /api/content-bank/:id/to-task` |
| Buat Deskripsi/Hashtag AI & Thumbnail AI | `POST /api/ai/generate-copy`, `POST /api/ai/generate-thumbnail` |
| Analitik & komentar FB/YT | `GET /api/analytics`, `GET /api/fb/comments`, `GET /api/yt/comments` |
