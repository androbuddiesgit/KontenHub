# Prompt Instalasi KontenHub (Siap Copy-Paste)

Bingung instal KontenHub? Copy seluruh isi blok kode di bawah, tempel ke agen AI kamu (mis. Muse), dan biarkan agen yang menginstalkan sampai selesai.

> Agen yang kamu pakai harus punya akses ke mesin/server tempat KontenHub akan diinstal (terminal/SSH), dan repo ini sudah di-clone atau bisa di-clone dari https://github.com/androbuddiesgit/KontenHub.

```text
Tolong instalkan KontenHub di mesin ini sampai selesai dan terverifikasi.

1. Baca dulu README.md di repo ini, terutama bagian "Instalasi — Pilih Jalur Dulu". Ikuti bagian itu sebagai acuan utama — jangan mengarang langkah sendiri.
2. Tanyakan saya jalur instalasi yang dipakai. Kalau saya tidak menentukan, pakai Jalur B (1 alat, paling mudah): satu mesin = server + penyimpanan lokal.
3. Jalankan langkah instalasi jalur itu sampai selesai: install Node.js 24+, clone repo (kalau belum), siapkan .env (mode 600), buat users.json owner, jalankan server, dan jadikan service systemd bila saya setuju.
4. Verifikasi dengan checklist di README (server jalan, login owner berhasil, 1 video test muncul di menu Konten, 1 job test di Jadwal).
5. Laporkan hasilnya: apa yang sudah selesai, URL dashboard, dan apa yang BELUM selesai.

Aturan penting:
- JANGAN pernah meminta password, token, atau kredensial mentah saya di chat. Kredensial (token Facebook Page, OAuth YouTube, API key AI, token Telegram) saya isi sendiri ke file .env (mode 600) atau lewat UI dashboard — cukup beri tahu saya key apa saja yang perlu diisi dan di mana.
- Jangan mengubah kode server.js / lib / public — instalasi saja.
- Kalau ada langkah yang gagal, jelaskan penyebabnya dan apa yang perlu saya putuskan. Jangan lanjut membabi buta.
```

## Setelah instalasi selesai

- Buka dashboard dan lanjutkan setup di README: **Setup Facebook Page**, **Setup YouTube Channel (OAuth 2.0)**, dan **Setup Agen**.
- Kalau mau agen AI tetap online terus (tidak mati saat browser ditutup), baca bagian "Supaya Agen Tetap Online Terus" di README.
