---
name: glints-cli
description: Generic, reusable Playwright + Google Chrome CLI for ANY user and ANY profession to audit/sync a Glints profile from a single profile.json, upload a PDF CV, search/filter/score jobs by salary & region, and track applications — without AI screenshots, network sniffing, or private API token extraction.
---

# Glints Local CLI (`glints_cli`) — Generic AI Operating Guide

## Design Principles
- **Works for any user & any profession** (IT, Marketing, Finance, Design, Healthcare, Admin, Sales, Engineering, etc.).
- **Single source of truth:** All personal CV data and job-search preferences live in `profile.json` (gitignored). Use `profile.example.json` as the template for any new user.
- **No personal data in code:** `glints_cli.mjs` contains zero hardcoded names, roles, cities, or skills.
- **Safe browser-only flow:** Uses installed Google Chrome (`channel: "chrome"`) with a persistent local profile (`.browser_profile/`, gitignored). Never sniff network traffic, extract cookies/auth tokens, call private Glints APIs, or bypass CAPTCHA/anti-bot gates.

## Setup for a New User
1. Copy `profile.example.json` → `profile.json`.
2. Read the user's CV/resume and populate every section of `profile.json`:
   - Identity & contact (`name`, `headline`, `location`, `phone`, `email`, `cv_path`, `links`)
   - Content (`bio`, `experiences`, `education`, `skills`, `certifications`)
   - Search preferences (`preferences.min_salary_idr`, `preferences.target_roles`, `preferences.location`, `preferences.allowed_regions`, `preferences.remote_ok`, `preferences.remote_only`, `preferences.include_hidden_salary`, `preferences.scrolls`, `preferences.max_shortlist`, `preferences.exclude_keywords`)
   *(Optional: `.env` values override `profile.json`, and CLI flags override `.env`.)*
3. Install once:
   ```powershell
   npm install
   ```
4. Human logs in once in visible Chrome:
   ```powershell
   node glints_cli.mjs login
   ```

## Workflow 1: Audit & Sync Profile from CV
1. Audit current profile vs `profile.json`:
   ```powershell
   node glints_cli.mjs audit
   ```
2. Sync missing/outdated sections (`check-before-input` is enabled — existing matching fields are skipped automatically):
   ```powershell
   node glints_cli.mjs sync
   # Or specific sections only:
   node glints_cli.mjs sync --only bio,resume,education,skills,portfolio,certificates
   # Force re-uploading a brand-new CV PDF:
   node glints_cli.mjs sync --only resume --force-resume
   ```
3. Check `reports/sync_report.json` for verified results and `reports/glints_cli.log` if any selector warning/error occurred.

## Workflow 2: Search, Filter & Apply (Hybrid CLI + Browser MCP)
1. **Fast discovery via CLI** — Search all configured `target_roles` in `profile.json`, deduplicate, filter by salary / region / `exclude_keywords`, and score against CV skills:
   ```powershell
   node glints_cli.mjs search-all
   # Or single role / overrides:
   node glints_cli.mjs search --role "<Role>" --min-salary 5000000 --remote --hide-unknown-salary
   ```
   Outputs: `reports/shortlist.md`, `reports/shortlist.json`, `tracker.json`.
2. **View tracked jobs:**
   ```powershell
   node glints_cli.mjs tracker
   node glints_cli.mjs tracker --status shortlisted
   ```
3. **Contextual apply via Browser MCP / Chrome subagent** (recommended because every company asks different screening questions in Glints' 5-step Apply wizard):
   - Open the shortlisted job URL in the user's logged-in browser.
   - Click `LAMAR` (`button[data-testid="apply-start"]`).
   - Verify Step 1/5 shows the latest CV PDF.
   - Read Step 2/5+ screening questions (e.g., industry experience radios, tech stack, notice period, salary, WFO readiness) and draft answers strictly from `profile.json` / user CV.
   - **Pause for user confirmation** before answering uncertain commitments or clicking the final **Kirim Lamaran** / Submit button (and never bypass CAPTCHA).
   - Fallback CLI shortcut (if applying manually without Browser MCP):
     ```powershell
     node glints_cli.mjs open <jobId> --start-apply
     ```
4. **Update status & prep notes:**
   ```powershell
   node glints_cli.mjs mark <jobId> applied --note "Applied via Glints web"
   ```

## Workflow 3: Web Dashboard & Interview Preparation
1. **Launch local web dashboard** (pure Node.js HTTP server at `http://127.0.0.1:3847`):
   ```powershell
   node glints_cli.mjs dashboard [--port 3847]
   ```
2. **Prepare tailored interview texts (AI responsibility when asked):**
   - Copy `interview_prep.example.json` → `interview_prep.json` if missing.
   - Read `profile.json` / user CV and write tailored answers into `interview_prep.json` (`intro`, `project` using STAR, `salary`, `strength_weakness`, `questions`, plus any role-specific highlights).
   - For a **specific job** in `tracker.json`, update that job's `company_notes`, `interview_script`, and `interview_date` (or let the user edit them live inside the dashboard's **Persiapan** modal).

## Known Glints UI Constraints
- **Work Experience add/edit is mobile-app-only on Glints web:** clicking add/edit opens a QR dialog (*"Fitur Ini Hanya Tersedia Di Aplikasi."*). Keep full work-experience bullets in `profile.json` (`experiences[]`) so the user can paste them quickly in the Glints mobile app.
- **Uploaded PDF filenames are hashed:** Glints renames uploaded PDFs to a random hash (`<hash>.pdf`). Verify replacement by confirming the hash changed in `verify.resumeLinks`.
- **Certificate date dropdowns:** Glints renders options as `<li><span>Option</span></li>` (handled automatically in `sync --only certificates`).
- **Logs first:** Always inspect `reports/glints_cli.log` whenever a selector or dropdown fails.
