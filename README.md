# Glints Local CLI (`glints_cli`)

Tool CLI lokal berbasis **Playwright + Google Chrome** yang dapat digunakan **oleh siapa saja dan untuk profesi apa saja**. Seluruh biodata CV dan preferensi pencarian kerja disimpan terpusat di **1 file JSON (`profile.json`)** — tanpa hardcoded data pribadi, tanpa sniff API privat, dan tanpa AI screenshot per langkah.

## Instalasi & Setup (Untuk User Baru)

```powershell
cd glints_cli
npm install
Copy-Item profile.example.json profile.json
```

Lalu isi **`profile.json`** sesuai CV dan target kerja kamu (`bio`, `cv_path`, `education`, `skills`, `certifications`, `links`, dan `preferences`).

> `profile.json`, `tracker.json`, `.browser_profile/`, `.env`, dan `reports/` otomatis diabaikan oleh `.gitignore` agar data pribadi tetap aman di lokal.

## Perintah Utama

```powershell
# 1. Login manual sekali di Chrome
node glints_cli.mjs login

# 2. Audit kelengkapan profil Glints vs profile.json
node glints_cli.mjs audit

# 3. Sinkronisasi profil penuh (check-before-input otomatis)
node glints_cli.mjs sync
node glints_cli.mjs sync --only resume --force-resume   # ganti PDF CV baru

# 4. Cari & skor lowongan untuk semua target_roles di profile.json
node glints_cli.mjs search-all
node glints_cli.mjs search --role "Nama Posisi" --min-salary 5000000 --remote

# 5. Kelola tracker & buka lowongan untuk lamar
node glints_cli.mjs tracker
node glints_cli.mjs open <id> --start-apply
node glints_cli.mjs mark <id> applied --note "Sudah apply"
```

## File Log & Laporan
- `reports/glints_cli.log` — Log eksekusi & error selektor
- `reports/sync_report.json` — Verifikasi sinkronisasi profil
- `reports/shortlist.md` & `reports/shortlist.json` — Daftar lowongan tersaring & skor kecocokan
- `tracker.json` — Pelacak status lamaran (anti-duplikat)

## Panduan untuk AI Agent
Lihat **`SKILL.md`**.
