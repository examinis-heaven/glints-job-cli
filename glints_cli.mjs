import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startDashboardServer } from "./dashboard_server.mjs";
import { runApiSearch } from "./fetch_apis.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(__dirname, ".browser_profile");
const PROFILE_JSON = path.join(__dirname, "profile.json");
const REPORTS_DIR = path.join(__dirname, "reports");
const TRACKER_JSON = path.join(__dirname, "tracker.json");
const LOG_FILE = path.join(REPORTS_DIR, "glints_cli.log");
const ENV_FILE = path.join(__dirname, ".env");

fs.mkdirSync(REPORTS_DIR, { recursive: true });

// Lightweight zero-dependency .env loader (does not overwrite existing process.env vars)
function loadEnvFile(filePath = ENV_FILE) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

function envBool(key, fallback = false) {
  const v = process.env[key];
  if (v === undefined || v === "") return fallback;
  return /^(1|true|yes|ya)$/i.test(String(v).trim());
}

function envList(key, fallback = []) {
  const v = process.env[key];
  if (!v) return fallback;
  return String(v)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function log(level, scope, message, meta = null) {
  const ts = new Date().toISOString();
  const metaStr = meta ? ` | ${JSON.stringify(meta)}` : "";
  const line = `[${ts}] [${level}] [${scope}] ${message}${metaStr}`;
  try {
    fs.appendFileSync(LOG_FILE, line + "\n", "utf8");
  } catch {
    // ignore log write errors
  }
  if (level === "ERROR" || level === "WARN") {
    console.error(line);
  } else {
    console.log(line);
  }
}

function loadJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function saveJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function askEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

async function launchChrome() {
  return chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless: false,
    viewport: { width: 1366, height: 860 },
    args: ["--disable-blink-features=AutomationControlled"],
  });
}

/**
 * Parse Indonesian salary strings like:
 *  - "Rp 6.000.000 - Rp 9.000.000"
 *  - "IDR 5 jt - 8 jt"
 *  - "Rp 7,5 jt"
 * Returns { min, max, raw } in IDR integers, or null if hidden/unparsed.
 */
function parseSalaryIdr(text) {
  if (!text) return null;
  const clean = text.replace(/\s+/g, " ").trim();
  const lower = clean.toLowerCase();
  if (lower.includes("dirahasiakan") || lower.includes("kompetitif") || lower.includes("negosiabel")) {
    return { min: null, max: null, raw: clean };
  }

  // Match "5 jt" / "5,5 juta" / "6.000.000"
  const jtMatches = [...lower.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:jt|juta)/g)];
  if (jtMatches.length > 0) {
    const vals = jtMatches.map((m) => Math.round(parseFloat(m[1].replace(",", ".")) * 1_000_000));
    return { min: Math.min(...vals), max: Math.max(...vals), raw: clean };
  }

  const numMatches = [...lower.matchAll(/(\d{1,3}(?:[.,]\d{3})+)/g)];
  if (numMatches.length > 0) {
    const vals = numMatches.map((m) => parseInt(m[1].replace(/[.,]/g, ""), 10)).filter((v) => v >= 500_000);
    if (vals.length > 0) {
      return { min: Math.min(...vals), max: Math.max(...vals), raw: clean };
    }
  }

  return { min: null, max: null, raw: clean };
}

function scoreJob(job, profile) {
  const hay = `${job.title} ${job.company} ${job.location} ${job.salaryText || ""} ${job.snippet || ""}`.toLowerCase();
  let score = 0;
  const matched = [];

  for (const bad of profile.preferences.exclude_keywords || []) {
    if (hay.includes(bad.toLowerCase())) {
      return { score: -100, matched: [], reason: `excluded:${bad}` };
    }
  }

  for (const role of profile.preferences.target_roles || []) {
    if (hay.includes(role.toLowerCase())) {
      score += 20;
      matched.push(`role:${role}`);
      break;
    }
  }

  for (const skill of profile.skills || []) {
    const s = skill.toLowerCase();
    if (s.length >= 2 && hay.includes(s)) {
      score += 8;
      matched.push(skill);
    }
  }

  if (profile.preferences?.remote_ok !== false && (hay.includes("remote") || hay.includes("wfh") || hay.includes("work from home"))) {
    score += 10;
    matched.push("remote");
  }
  const preferredRegions = (profile.preferences?.allowed_regions || profile.preferences?.cities || []).map((r) => String(r).toLowerCase());
  if (preferredRegions.length > 0 && preferredRegions.some((r) => hay.includes(r))) {
    score += 8;
    matched.push("region");
  }

  return { score, matched: [...new Set(matched)].slice(0, 8), reason: "ok" };
}

function shortIdFromUrl(url) {
  const m = url.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (m) return m[1].slice(0, 8);
  return crypto.createHash("sha256").update(String(url)).digest("hex").slice(0, 8);
}

function formatRupiah(val) {
  if (!val) return "-";
  return "Rp " + val.toLocaleString("id-ID");
}

async function cmdLogin() {
  const ctx = await launchChrome();
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto("https://glints.com/id/login", { waitUntil: "domcontentloaded" });
    console.log("\n[login] Chrome terbuka. Silakan login manual di browser (termasuk jika ada verifikasi/CAPTCHA).");
    await askEnter("[login] Tekan ENTER di terminal setelah kamu selesai login... ");
    console.log(`[login] Sesi browser tersimpan lokal di: ${PROFILE_DIR}`);
  } finally {
    await ctx.close();
  }
}

async function cmdAudit() {
  const profile = loadJson(PROFILE_JSON, {});
  const ctx = await launchChrome();
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto("https://glints.com/id/profile", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3500);

    const url = page.url();
    if (url.includes("/login")) {
      console.log("[audit] Belum login. Jalankan: node glints_cli.mjs login");
      return;
    }

    const bodyText = await page.evaluate(() => document.body.innerText);
    const bodyLower = bodyText.toLowerCase();
    const resumeLinks = await page.evaluate(() =>
      [...document.querySelectorAll("a")].filter((a) => /\.pdf/i.test(a.innerText)).map((a) => a.innerText.trim())
    );
    const checks = {
      hasResumePdf: resumeLinks.length > 0,
      hasBio: profile.bio ? bodyText.includes(profile.bio.slice(0, 35)) : null,
      hasPortfolio: profile.links?.portfolio ? bodyLower.includes(profile.links.portfolio.replace(/^https?:\/\//, "").toLowerCase()) : null,
      hasLinkedIn: profile.links?.linkedin ? bodyLower.includes(profile.links.linkedin.split("/").pop().toLowerCase()) : null,
      hasGitHub: profile.links?.github_personal ? bodyLower.includes(profile.links.github_personal.replace(/^https?:\/\//, "").toLowerCase()) : null,
      hasEducationDesc: profile.education?.[0]?.description ? bodyText.includes(profile.education[0].description.slice(0, 30)) : null,
      skillsMatched: Array.isArray(profile.skills)
        ? `${profile.skills.filter((s) => bodyLower.includes(s.toLowerCase())).length}/${profile.skills.length}`
        : "0/0",
      certificatesMatched: Array.isArray(profile.certifications)
        ? `${profile.certifications.filter((c) => bodyLower.includes(c.name.toLowerCase())).length}/${profile.certifications.length}`
        : "0/0",
      experiencesMatched: Array.isArray(profile.experiences)
        ? `${profile.experiences.filter((e) => bodyLower.includes(e.company.toLowerCase().slice(0, 12))).length}/${profile.experiences.length}`
        : "0/0",
    };

    const reportPath = path.join(REPORTS_DIR, "profile_audit.json");
    saveJson(reportPath, {
      auditedAt: new Date().toISOString(),
      url,
      checks,
      excerpt: bodyText.slice(0, 4000),
    });

    console.log("\n=== AUDIT PROFIL GLINTS ===");
    for (const [k, v] of Object.entries(checks)) {
      console.log(`  ${v ? "[OK]" : "[BELUM]"} ${k}`);
    }
    console.log(`\nTersimpan ke: ${reportPath}`);
    if (profile.bio && !checks.hasBio) {
      console.log("\nTip: Jalankan `node glints_cli.mjs fill-bio` untuk membantu mengisi bagian Tentang Saya.");
    }
  } finally {
    await ctx.close();
  }
}

async function cmdFillBio(args) {
  const profile = loadJson(PROFILE_JSON, {});
  if (!profile.bio) {
    console.log("[fill-bio] `bio` kosong di profile.json");
    return;
  }

  const ctx = await launchChrome();
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto("https://glints.com/id/profile", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3000);

    // Try clicking edit button near "Tentang Saya"
    const clicked = await page.evaluate(() => {
      const headings = [...document.querySelectorAll("h1, h2, h3, h4, div, span, p")];
      const target = headings.find((el) => el.childElementCount === 0 && el.textContent?.trim() === "Tentang Saya");
      if (!target) return false;
      let container = target.parentElement;
      for (let i = 0; i < 4 && container; i++) {
        const btn = container.querySelector("button, [role='button']");
        if (btn && btn.textContent?.toLowerCase().match(/edit|ubah|tambah|\+/)) {
          btn.click();
          return true;
        }
        container = container.parentElement;
      }
      return false;
    });

    if (clicked) {
      await page.waitForTimeout(1000);
      const textarea = page.locator("textarea").first();
      if ((await textarea.count()) > 0) {
        await textarea.fill(profile.bio);
        console.log("[fill-bio] Bio sudah diisikan ke kolom textarea.");
      } else {
        console.log("[fill-bio] Modal terbuka tapi textarea tidak ditemukan otomatis. Silakan tempel manual:");
        console.log("\n" + profile.bio + "\n");
      }
    } else {
      console.log("[fill-bio] Tombol edit 'Tentang Saya' belum terdeteksi otomatis.");
      console.log("[fill-bio] Silakan klik edit 'Tentang Saya' di Chrome lalu tempel teks ini:\n");
      console.log(profile.bio + "\n");
    }

    if (args["auto-save"]) {
      const saveBtn = page.getByRole("button", { name: /simpan|save/i }).first();
      if ((await saveBtn.count()) > 0) {
        await saveBtn.click();
        await page.waitForTimeout(1500);
        console.log("[fill-bio] Tombol Simpan diklik.");
      }
    } else {
      await askEnter("[fill-bio] Silakan cek di Chrome & klik Simpan, lalu tekan ENTER untuk menutup... ");
    }
  } finally {
    await ctx.close();
  }
}

async function cmdSearch(args) {
  const profile = loadJson(PROFILE_JSON, {});
  // Override preferences from .env (and CLI flags override .env)
  const envExcludes = envList("EXCLUDE_KEYWORDS", []);
  if (envExcludes.length > 0) {
    profile.preferences = profile.preferences || {};
    profile.preferences.exclude_keywords = envExcludes;
  }

  const profileRoles = Array.isArray(profile.preferences?.target_roles) ? profile.preferences.target_roles : [];
  const envRoles = envList("TARGET_ROLES", profileRoles);
  const roles = args.all
    ? envRoles.length > 0
      ? envRoles
      : profileRoles
    : [args.role || envRoles[0] || profileRoles[0] || ""];

  if (!roles.filter(Boolean).length) {
    console.log("[search] TARGET_ROLES kosong. Isi preferences.target_roles di profile.json atau gunakan --role \"...\".");
    return;
  }

  const minSalary = Number(args["min-salary"] || process.env.MIN_SALARY_IDR || profile.preferences?.min_salary_idr || 0);
  const remoteOnly = args.remote !== undefined ? Boolean(args.remote) : envBool("REMOTE_ONLY", Boolean(profile.preferences?.remote_only));
  const includeHiddenSalary = args["hide-unknown-salary"]
    ? false
    : envBool("INCLUDE_HIDDEN_SALARY", profile.preferences?.include_hidden_salary !== false);
  const locationName = args.location || process.env.LOCATION || profile.preferences?.location || "All Cities/Provinces";
  const allowedRegions = envList("ALLOWED_REGIONS", profile.preferences?.allowed_regions || []).map((r) => String(r).toLowerCase());
  const scrollSteps = Math.max(1, Math.min(8, Number(args.scrolls || process.env.SCROLLS || profile.preferences?.scrolls || 3)));
  const maxShortlist = Math.max(1, Number(args.limit || process.env.MAX_SHORTLIST || profile.preferences?.max_shortlist || 25));

  log("INFO", "search", `Starting search`, { roles, minSalary, locationName, allowedRegionsCount: allowedRegions.length, remoteOnly, includeHiddenSalary, scrollSteps });

  const ctx = await launchChrome();
  const tracker = loadJson(TRACKER_JSON, { jobs: {} });
  const shortlistMap = new Map();
  let totalCards = 0;

  try {
    const page = ctx.pages()[0] || (await ctx.newPage());

    for (const role of roles) {
      const params = new URLSearchParams();
      params.set("keyword", role);
      params.set("country", "ID");
      params.set("locationName", locationName);
      if (remoteOnly) params.set("workArrangementOptions", "REMOTE");

      const searchUrl = `https://glints.com/id/opportunities/jobs/explore?${params.toString()}`;
      log("INFO", "search", `Opening role="${role}"`, { searchUrl });
      await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(3500);

      for (let i = 0; i < scrollSteps; i++) {
        await page.evaluate(() => window.scrollBy(0, document.body.scrollHeight * 0.7));
        await page.waitForTimeout(1500);
      }

      const rawJobs = await page.evaluate(() => {
        const seen = new Set();
        const results = [];
        const links = [...document.querySelectorAll('a[href*="/opportunities/jobs/"]')];

        for (const a of links) {
          const href = a.href.split("?")[0];
          if (!href.includes("/opportunities/jobs/") || href.endsWith("/explore") || seen.has(href)) continue;
          seen.add(href);

          let card = a;
          for (let i = 0; i < 4 && card.parentElement; i++) {
            const textLen = (card.innerText || "").trim().length;
            if (textLen >= 60 && textLen <= 1200) break;
            card = card.parentElement;
          }
          const rawText = (card.innerText || a.innerText || "").replace(/\s+/g, " ").trim();
          const lines = (card.innerText || "")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);

          const titleText = (a.innerText || lines[0] || "").replace(/\s+/g, " ").trim().slice(0, 120);
          const salaryLine = lines.find((l) => /rp|idr|\bjt\b|juta|dirahasiakan|gaji tidak ditampilkan/i.test(l)) || "";
          const isMetaLine = (l) => {
            const low = l.toLowerCase();
            if (!l || l === titleText) return true;
            if (/rp|idr|\bjt\b|juta|dirahasiakan|gaji tidak ditampilkan/i.test(l)) return true;
            if (/^(penuh waktu|paruh waktu|magang|freelance|kontrak|remote|hybrid|onsite|di lokasi|wfh|kerja di rumah|bisa remote|baru|aktif|premium|hot|mendesak|lamar cepat|dilamar)/i.test(low)) return true;
            if (/^\d+\s*(jam|hari|minggu|bulan|tahun|thn|bln)/i.test(low)) return true;
            if (/^(min\.|maks\.|pengalaman|minimal)/i.test(low)) return true;
            if (/^(jakarta|surabaya|bandung|sidoarjo|tangerang|bekasi|depok|bogor|bali|denpasar|badung|yogyakarta|semarang|malang|medan|makassar|kab\.|kota )/i.test(low)) return true;
            return false;
          };
          const companyLine = lines.find((l) => !isMetaLine(l)) || lines[1] || "";
          results.push({
            title: titleText,
            company: companyLine,
            location: lines.find((l) => /jakarta|surabaya|bandung|sidoarjo|tangerang|bekasi|bali|denpasar|remote|wfh|hybrid|jawa|yogyakarta|semarang|malang/i.test(l)) || "",
            salaryText: salaryLine,
            snippet: rawText.slice(0, 400),
            url: href,
          });
        }
        return results;
      });

      totalCards += rawJobs.length;
      for (const j of rawJobs) {
        if (!j.title || j.title.length < 3) continue;
        const salary = parseSalaryIdr(j.salaryText);
        const { score, matched, reason } = scoreJob(j, profile);
        if (score < 0) continue;

        if (!includeHiddenSalary && !salary?.max) continue;
        if (minSalary > 0 && salary?.max && salary.max < minSalary) continue;

        if (allowedRegions.length > 0 && !remoteOnly) {
          const locHay = `${j.location} ${j.snippet}`.toLowerCase();
          const isRemoteJob = locHay.includes("remote") || locHay.includes("wfh") || locHay.includes("work from home");
          const inAllowedRegion = allowedRegions.some((reg) => locHay.includes(reg));
          if (!inAllowedRegion && !isRemoteJob) continue;
        }

        const id = shortIdFromUrl(j.url);
        const entry = {
          id,
          queryRole: role,
          title: j.title,
          company: j.company,
          location: j.location,
          salaryRaw: j.salaryText || "-",
          salaryMin: salary?.min || null,
          salaryMax: salary?.max || null,
          score,
          matched,
          reason,
          url: j.url,
          status: tracker.jobs[id]?.status || "new",
          note: tracker.jobs[id]?.note || "",
          foundAt: tracker.jobs[id]?.foundAt || new Date().toISOString(),
        };
        if (!shortlistMap.has(id) || entry.score > shortlistMap.get(id).score) {
          shortlistMap.set(id, entry);
        }
        if (!tracker.jobs[id]) tracker.jobs[id] = entry;
        else {
          tracker.jobs[id].score = entry.score;
          tracker.jobs[id].matched = entry.matched;
          tracker.jobs[id].salaryRaw = entry.salaryRaw;
          tracker.jobs[id].company = entry.company;
        }
      }
    }

    const shortlist = [...shortlistMap.values()]
      .sort((a, b) => b.score - a.score || (b.salaryMax || 0) - (a.salaryMax || 0))
      .slice(0, maxShortlist);

    saveJson(TRACKER_JSON, tracker);

    const jsonOut = path.join(REPORTS_DIR, "shortlist.json");
    const mdOut = path.join(REPORTS_DIR, "shortlist.md");
    saveJson(jsonOut, shortlist);

    const mdLines = [
      `# Shortlist Lowongan Glints`,
      ``,
      `- **Roles:** ${roles.join(", ")}`,
      `- **Min Gaji:** ${formatRupiah(minSalary)}`,
      `- **Lokasi:** ${locationName} | **Remote Only:** ${remoteOnly ? "Ya" : "Tidak"}`,
      `- **Ditampilkan:** ${shortlist.length} terbaik (dari ${totalCards} card)`,
      ``,
      `| # | ID | Skor | Posisi | Perusahaan | Gaji | Lokasi | Status | Link |`,
      `|---|---|---|---|---|---|---|---|---|`,
      ...shortlist.map(
        (j, i) =>
          `| ${i + 1} | \`${j.id}\` | ${j.score} | ${j.title.replace(/\|/g, "/")} | ${j.company.replace(/\|/g, "/")} | ${j.salaryRaw.replace(/\|/g, "/")} | ${j.location.replace(/\|/g, "/")} | ${j.status} | [Buka](${j.url}) |`
      ),
    ];
    fs.writeFileSync(mdOut, mdLines.join("\n"), "utf8");

    console.log(`\n=== HASIL (${shortlist.length} terbaik dari ${totalCards} card) ===`);
    shortlist.slice(0, 15).forEach((j, i) => {
      console.log(
        `${String(i + 1).padStart(2, " ")}. [${j.id}] (skor ${j.score}) ${j.title} — ${j.company} | ${j.salaryRaw} | ${j.location} [${j.status}]`
      );
    });
    console.log(`\nShortlist tersimpan:\n  - ${jsonOut}\n  - ${mdOut}\n  - ${TRACKER_JSON}`);
  } finally {
    await ctx.close();
  }
}

function cmdTracker(args) {
  const tracker = loadJson(TRACKER_JSON, { jobs: {} });
  let list = Object.values(tracker.jobs);
  if (args.status) {
    list = list.filter((j) => j.status === args.status);
  }
  list.sort((a, b) => (b.score || 0) - (a.score || 0));

  console.log(`\n=== TRACKER LAMARAN (${list.length} item) ===`);
  if (list.length === 0) {
    console.log("Belum ada data. Jalankan: node glints_cli.mjs search-all  atau  node glints_cli.mjs search --role \"Posisi\"");
    return;
  }
  list.forEach((j, i) => {
    console.log(
      `${String(i + 1).padStart(2, " ")}. [${j.id}] [${j.status.padEnd(11, " ")}] (skor ${j.score}) ${j.title} — ${j.company} | ${j.salaryRaw}${j.note ? ` | Note: ${j.note}` : ""}`
    );
  });
}

function cmdMark(args) {
  const [id, status] = args._;
  if (!id || !status) {
    console.log("Usage: node glints_cli.mjs mark <id> <new|shortlisted|applied|skipped|interview> [--note \"...\"]");
    return;
  }
  const tracker = loadJson(TRACKER_JSON, { jobs: {} });
  if (!tracker.jobs[id]) {
    console.log(`[mark] ID tidak ditemukan: ${id}`);
    return;
  }
  tracker.jobs[id].status = status;
  if (args.note) tracker.jobs[id].note = args.note;
  tracker.jobs[id].updatedAt = new Date().toISOString();
  saveJson(TRACKER_JSON, tracker);
  console.log(`[mark] ${id} (${tracker.jobs[id].title}) -> ${status}`);
}

async function cmdOpen(args) {
  const target = args._[0];
  if (!target) {
    console.log("Usage: node glints_cli.mjs open <id-atau-url> [--start-apply]");
    return;
  }
  const tracker = loadJson(TRACKER_JSON, { jobs: {} });
  const job = tracker.jobs[target];
  const url = job ? job.url : target;

  const ctx = await launchChrome();
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(2500);
    log("INFO", "open", `Opened job URL: ${url}`);
    if (job) {
      console.log(`[open] ${job.title} — ${job.company} | ${job.salaryRaw}`);
    }

    if (args["start-apply"]) {
      const applyBtn = page.locator('button[data-testid="apply-start"]:visible').first();
      if (await applyBtn.count()) {
        await applyBtn.click();
        await page.waitForTimeout(1500);
        log("INFO", "open", "Clicked button[data-testid='apply-start'] — menunggu review & submit manual user");
      } else {
        log("WARN", "open", "button[data-testid='apply-start'] not found on page", { url });
      }
    }

    const ans = await askEnter(
      "[open] Review & klik Submit/Lamar manual di Chrome (jangan lewati CAPTCHA). Ketik status baru (applied/skipped/shortlisted) atau ENTER untuk selesai: "
    );
    if (job && ["applied", "skipped", "shortlisted", "interview"].includes(ans.toLowerCase())) {
      tracker.jobs[target].status = ans.toLowerCase();
      tracker.jobs[target].updatedAt = new Date().toISOString();
      saveJson(TRACKER_JSON, tracker);
      log("INFO", "open", `Tracker updated: ${target} -> ${ans.toLowerCase()}`);
    }
  } finally {
    await ctx.close();
  }
}

async function clickSaveInModal(page) {
  await page.waitForTimeout(400);
  const clicked = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button")].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !b.disabled;
    });
    const save = btns.reverse().find((b) => /^simpan$|^save$|^unggah$|^upload$/i.test(b.innerText.trim()));
    if (save) {
      save.click();
      return save.innerText.trim();
    }
    return null;
  });
  if (clicked) await page.waitForTimeout(2000);
  return clicked;
}

/**
 * Sync profile.json -> Glints profile via visible Chrome DOM.
 * Supports: --only bio,resume,education,skills,portfolio
 */
async function cmdSync(args) {
  const profile = loadJson(PROFILE_JSON, null);
  if (!profile) {
    console.log("[sync] profile.json tidak ditemukan.");
    return;
  }

  const allSteps = ["bio", "resume", "education", "skills", "portfolio", "certificates"];
  const steps = args.only
    ? String(args.only)
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => allSteps.includes(s))
    : allSteps;

  const ctx = await launchChrome();
  const report = { syncedAt: new Date().toISOString(), steps: {}, verify: {} };

  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto("https://glints.com/id/profile", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3500);

    if (page.url().includes("/login")) {
      console.log("[sync] Belum login. Jalankan dulu: node glints_cli.mjs login");
      return;
    }

    // Snapshot existing profile DOM text ONCE before any input/edit
    const initialBodyText = await page.evaluate(() => document.body.innerText);
    const initialBodyLower = initialBodyText.toLowerCase();
    const initialResumeLinks = await page.evaluate(() =>
      [...document.querySelectorAll("a")].filter((a) => /\.pdf/i.test(a.innerText)).map((a) => a.innerText.trim())
    );
    log("INFO", "sync", "Initial profile snapshot captured", {
      resumeCount: initialResumeLinks.length,
      steps,
    });

    // 1. BIO ("TENTANG SAYA") — check before input
    if (steps.includes("bio") && profile.bio) {
      if (initialBodyText.includes(profile.bio.slice(0, 40))) {
        log("INFO", "bio", "Skipped — bio already matches profile.json");
        report.steps.bio = "ALREADY_MATCHED";
      } else {
        try {
          const opened = await page.evaluate(() => {
            const hs = [...document.querySelectorAll("h1,h2,h3,h4")];
            const h = hs.find((el) => el.innerText.trim().toUpperCase() === "TENTANG SAYA");
            if (!h) return false;
            const btn = [...h.parentElement.parentElement.querySelectorAll("button")].find((b) =>
              /edit|ubah|tambahkan/i.test(b.innerText.trim())
            );
            if (btn) {
              btn.click();
              return true;
            }
            return false;
          });
          if (opened) {
            await page.waitForTimeout(1000);
            const ta = page.locator("textarea:visible").first();
            await ta.fill(profile.bio);
            const saved = await clickSaveInModal(page);
            report.steps.bio = saved ? "SAVED" : "FILLED_NO_SAVE";
            log("INFO", "bio", `Result: ${report.steps.bio}`);
          } else {
            report.steps.bio = "BTN_NOT_FOUND";
            log("WARN", "bio", "Edit/Add button not found for TENTANG SAYA");
          }
        } catch (e) {
          log("ERROR", "bio", e.message);
          report.steps.bio = `ERROR: ${e.message}`;
        }
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(600);
      }
    }

    // 2. RESUME / CV PDF — skip if already uploaded unless --force-resume
    if (steps.includes("resume") && profile.cv_path) {
      if (initialResumeLinks.length > 0 && !args["force-resume"]) {
        log("INFO", "resume", "Skipped — PDF already exists (use --force-resume to re-upload)", {
          existing: initialResumeLinks,
        });
        report.steps.resume = `ALREADY_EXISTS: ${initialResumeLinks.join(", ")}`;
      } else if (!fs.existsSync(profile.cv_path)) {
        log("WARN", "resume", `CV file not found: ${profile.cv_path}`);
        report.steps.resume = `FILE_NOT_FOUND: ${profile.cv_path}`;
      } else {
        try {
          const clickedResume = await page.evaluate(() => {
            const resumeH = [...document.querySelectorAll("h1,h2,h3,h4")].find(
              (h) => h.innerText.trim().toUpperCase() === "RESUME"
            );
            if (!resumeH) return false;
            const btn = [...resumeH.parentElement.parentElement.querySelectorAll("button")].find((b) =>
              /edit|ubah|tambahkan|unggah/i.test(b.innerText.trim())
            );
            if (btn) {
              btn.click();
              return true;
            }
            return false;
          });
          if (clickedResume) {
            await page.waitForTimeout(1500);
            const pdfInput = page.locator('input[type="file"][accept*="pdf"]').first();
            if (await pdfInput.count()) {
              await pdfInput.setInputFiles(profile.cv_path);
              await page.waitForTimeout(4500);
              const saved = await clickSaveInModal(page);
              report.steps.resume = saved ? "UPLOADED_SAVED" : "UPLOADED_NO_SAVE";
              log("INFO", "resume", `Result: ${report.steps.resume}`);
            } else {
              report.steps.resume = "PDF_INPUT_NOT_FOUND";
              log("WARN", "resume", "input[type=file][accept*=pdf] not found");
            }
          } else {
            report.steps.resume = "BTN_NOT_FOUND";
            log("WARN", "resume", "RESUME Edit/Add button not found");
          }
        } catch (e) {
          log("ERROR", "resume", e.message);
          report.steps.resume = `ERROR: ${e.message}`;
        }
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(800);
      }
    }

    // 3. EDUCATION — check before input
    if (steps.includes("education") && profile.education?.[0]?.description) {
      if (initialBodyText.includes(profile.education[0].description.slice(0, 35))) {
        log("INFO", "education", "Skipped — education description already matches profile.json");
        report.steps.education = "ALREADY_MATCHED";
      } else {
        try {
          const opened = await page.evaluate(() => {
            const btn = document.querySelector('button[aria-label="profile-segment-edit-button-education"]');
            if (!btn) return false;
            btn.click();
            return true;
          });
          if (opened) {
            await page.waitForTimeout(1500);
            const ta = page.locator("textarea:visible").first();
            if (await ta.count()) {
              await ta.fill(profile.education[0].description);
              const saved = await clickSaveInModal(page);
              report.steps.education = saved ? "SAVED" : "FILLED_NO_SAVE";
              log("INFO", "education", `Result: ${report.steps.education}`);
            } else {
              report.steps.education = "NO_TEXTAREA";
              log("WARN", "education", "Textarea not found in education modal");
            }
          } else {
            report.steps.education = "BTN_NOT_FOUND";
            log("WARN", "education", "profile-segment-edit-button-education not found");
          }
        } catch (e) {
          log("ERROR", "education", e.message);
          report.steps.education = `ERROR: ${e.message}`;
        }
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(600);
      }
    }

    // 4. SKILLS — check existing skills first, only add missing ones
    if (steps.includes("skills") && Array.isArray(profile.skills) && profile.skills.length > 0) {
      const missingSkills = profile.skills.filter((s) => !initialBodyLower.includes(s.toLowerCase()));
      if (missingSkills.length === 0) {
        log("INFO", "skills", "Skipped — all skills already present on profile");
        report.steps.skills = "ALREADY_MATCHED";
      } else {
        log("INFO", "skills", `Adding ${missingSkills.length} missing skills`, { missingSkills });
        const added = [];
        const skipped = [];
        try {
          const opened = await page.evaluate(() => {
            const hs = [...document.querySelectorAll("h1,h2,h3,h4")];
            const h = hs.find((el) => el.innerText.trim().toUpperCase() === "SKILLS");
            if (!h) return false;
            const btn = [...h.parentElement.parentElement.querySelectorAll("button")].find((b) =>
              /edit|ubah|tambahkan/i.test(b.innerText.trim())
            );
            if (btn) {
              btn.click();
              return true;
            }
            return false;
          });
          if (opened) {
            await page.waitForTimeout(1500);
            const input = page
              .locator('input[type="text"]:visible, input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):visible')
              .last();
            if (await input.count()) {
              for (const skill of missingSkills) {
                try {
                  await input.click();
                  await input.fill(skill);
                  await page.waitForTimeout(600);
                  const picked = await page.evaluate((target) => {
                    const low = target.toLowerCase();
                    const opts = [
                      ...document.querySelectorAll(
                        'li, [role="option"], div[class*="Option"], div[class*="option"], div[class*="MenuItem"], div[class*="item"]'
                      ),
                    ].filter((el) => {
                      const r = el.getBoundingClientRect();
                      return r.width > 0 && r.height > 0 && el.childElementCount <= 2;
                    });
                    const exact = opts.find((el) => el.innerText.trim().toLowerCase() === low);
                    const partial = opts.find(
                      (el) => el.innerText.trim().toLowerCase().includes(low) && el.innerText.trim().length <= target.length + 12
                    );
                    const match = exact || partial;
                    if (match) {
                      match.click();
                      return match.innerText.trim().replace(/\s+/g, " ");
                    }
                    return null;
                  }, skill);
                  if (picked) {
                    added.push(picked);
                    log("INFO", "skills", `Added skill: ${picked}`);
                  } else {
                    skipped.push(skill);
                    log("WARN", "skills", `Skill not matched in autocomplete: ${skill}`);
                  }
                  await page.waitForTimeout(200);
                } catch {
                  skipped.push(skill);
                }
              }
              const saved = await clickSaveInModal(page);
              report.steps.skills = { saved: Boolean(saved), addedCount: added.length, skipped };
            } else {
              report.steps.skills = "NO_INPUT";
              log("WARN", "skills", "Skills autocomplete input not found");
            }
          } else {
            report.steps.skills = "BTN_NOT_FOUND";
            log("WARN", "skills", "SKILLS Edit button not found");
          }
        } catch (e) {
          log("ERROR", "skills", e.message);
          report.steps.skills = `ERROR: ${e.message}`;
        }
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(600);
      }
    }

    // 5. PORTFOLIO / LINKS — check before input
    if (steps.includes("portfolio") && profile.links) {
      const checks = [
        profile.links.portfolio && !initialBodyLower.includes(profile.links.portfolio.replace(/^https?:\/\//, "").toLowerCase()),
        profile.links.linkedin && !initialBodyLower.includes(profile.links.linkedin.split("/").pop().toLowerCase()),
        profile.links.github_personal && !initialBodyLower.includes(profile.links.github_personal.replace(/^https?:\/\//, "").toLowerCase()),
      ];
      if (!checks.some(Boolean)) {
        log("INFO", "portfolio", "Skipped — portfolio, LinkedIn, and GitHub already present");
        report.steps.portfolio = "ALREADY_MATCHED";
      } else {
        try {
          const opened = await page.evaluate(() => {
            const btns = [...document.querySelectorAll("button")];
            const btn = btns.find((b) => /TAMBAHKAN PORTOFOLIO/i.test(b.innerText));
            if (btn) {
              btn.scrollIntoView({ block: "center" });
              btn.click();
              return true;
            }
            return false;
          });
          if (opened) {
            await page.waitForTimeout(1500);
            await page.evaluate((links) => {
              const setVal = (el, val) => {
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
                setter.call(el, val);
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
              };
              const els = [...document.querySelectorAll("input")].filter((el) => el.getBoundingClientRect().width > 0);
              for (const el of els) {
                const label = `${el.name} ${el.placeholder} ${el.closest("div")?.parentElement?.innerText || ""}`.toLowerCase();
                if (label.includes("linkedin") && links.linkedin && !el.value) setVal(el, links.linkedin);
                else if (label.includes("github") && links.github_personal && !el.value) setVal(el, links.github_personal);
                else if (
                  (label.includes("website") || label.includes("situs") || label.includes("yoursite") || label.includes("portofolio") || label.includes("portfolio")) &&
                  links.portfolio &&
                  !el.value
                ) {
                  setVal(el, links.portfolio);
                }
              }
            }, profile.links);
            const saved = await clickSaveInModal(page);
            report.steps.portfolio = saved ? "SAVED" : "FILLED_NO_SAVE";
            log("INFO", "portfolio", `Result: ${report.steps.portfolio}`);
          } else {
            report.steps.portfolio = "BTN_NOT_FOUND_OR_ALREADY_EXISTS";
            log("WARN", "portfolio", "TAMBAHKAN PORTOFOLIO button not found");
          }
        } catch (e) {
          log("ERROR", "portfolio", e.message);
          report.steps.portfolio = `ERROR: ${e.message}`;
        }
      }
    }

    // 6. CERTIFICATES (skips ones already present on the profile page)
    if (steps.includes("certificates") && Array.isArray(profile.certifications) && profile.certifications.length > 0) {
      const added = [];
      const skipped = [];

      const selectDropdownOption = async (btnName, optionText) => {
        const btn = page.locator(`button[name="${btnName}"]`).first();
        if (!(await btn.count())) {
          log("WARN", "certificates.dropdown", `Button not found: button[name="${btnName}"]`, { optionText });
          return false;
        }
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        await page.waitForTimeout(450);

        const picked = await page.evaluate((target) => {
          const low = String(target).toLowerCase();
          // Glints renders dropdown items as <li><span>Text</span></li>
          const items = [...document.querySelectorAll("li, [role='option']")].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (el.innerText || "").trim().length > 0;
          });
          const exact = items.find((el) => el.innerText.trim().toLowerCase() === low);
          const partial = items.find((el) => el.innerText.trim().toLowerCase().startsWith(low.slice(0, 3)));
          const match = exact || partial;
          if (match) {
            match.scrollIntoView({ block: "center" });
            match.click();
            return match.innerText.trim();
          }
          return null;
        }, optionText);

        if (!picked) {
          log("WARN", "certificates.dropdown", `Option not matched for ${btnName}`, { optionText });
        } else {
          log("INFO", "certificates.dropdown", `Selected ${btnName} -> ${picked}`);
        }
        await page.waitForTimeout(300);
        return Boolean(picked);
      };

      const splitMonthYear = (str) => {
        if (!str) return null;
        const parts = str.trim().split(/\s+/);
        if (parts.length < 2) return null;
        return { month: parts[0], year: parts[parts.length - 1] };
      };

      try {
        const existingText = await page.evaluate(() => document.body.innerText.toLowerCase());
        for (const cert of profile.certifications) {
          if (existingText.includes(cert.name.toLowerCase())) {
            skipped.push(`${cert.name} (already exists)`);
            continue;
          }
          const addBtn = page.getByRole("button", { name: /TAMBAH SERTIFIKAT/i }).first();
          if (!(await addBtn.count())) {
            skipped.push(`${cert.name} (button not found)`);
            continue;
          }
          await addBtn.scrollIntoViewIfNeeded();
          await addBtn.click();
          await page.waitForTimeout(1000);

          const titleInput = page.locator('input[name="title"]').first();
          const orgInput = page.locator('input[name="organization"]').first();
          const notesTa = page.locator('textarea[name="notes"]').first();

          if (!(await titleInput.count())) {
            skipped.push(`${cert.name} (modal did not open)`);
            continue;
          }

          await titleInput.fill(cert.name);
          await orgInput.fill(cert.issuer);

          const startMY = splitMonthYear(cert.issued);
          if (startMY) {
            await selectDropdownOption("startMonth", startMY.month);
            await selectDropdownOption("startYear", startMY.year);
          }

          const endMY = splitMonthYear(cert.valid_until);
          if (endMY) {
            await selectDropdownOption("endMonth", endMY.month);
            await selectDropdownOption("endYear", endMY.year);
          } else {
            const cb = page.locator('input[name="isPresent"]').first();
            if (await cb.count()) {
              await cb.check({ force: true }).catch(async () => {
                await page.evaluate(() => {
                  const el = document.querySelector('input[name="isPresent"]');
                  if (el) el.click();
                });
              });
              await page.waitForTimeout(250);
            }
          }

          const noteLines = [
            cert.credential_id ? `ID / No. Sertifikat: ${cert.credential_id}` : "",
            cert.issued ? `Tanggal Terbit: ${cert.issued}` : "",
            cert.valid_until ? `Berlaku hingga: ${cert.valid_until}` : "",
          ].filter(Boolean);
          if (noteLines.length && (await notesTa.count())) {
            await notesTa.fill(noteLines.join(" | "));
          }

          const saved = await clickSaveInModal(page);
          if (saved) {
            added.push(cert.name);
            log("INFO", "certificates", `Saved certificate: ${cert.name}`);
          } else {
            skipped.push(`${cert.name} (save button disabled/not clicked)`);
            log("WARN", "certificates", `Save button disabled/missing for: ${cert.name}`);
            const closeBtn = page.locator('button[data-testid="modal-close-btn"]').first();
            if (await closeBtn.count()) await closeBtn.click();
          }

          await page.waitForTimeout(1000);
        }
        report.steps.certificates = { addedCount: added.length, added, skipped };
      } catch (e) {
        log("ERROR", "certificates", e.message, { url: page.url() });
        report.steps.certificates = `ERROR: ${e.message}`;
      }
    }

    // Final DOM verification after reload
    await page.goto("https://glints.com/id/profile", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(3000);
    const bodyText = await page.evaluate(() => document.body.innerText);
    const resumeLinks = await page.evaluate(() =>
      [...document.querySelectorAll("a")].filter((a) => /\.pdf/i.test(a.innerText)).map((a) => a.innerText.trim())
    );
    report.verify = {
      resumeLinks,
      hasBio: profile.bio ? bodyText.includes(profile.bio.slice(0, 35)) : null,
      hasEducationDesc: profile.education?.[0]?.gpa ? bodyText.includes(profile.education[0].gpa.split(" ")[0]) : null,
      hasPortfolio: profile.links?.portfolio ? bodyText.includes(profile.links.portfolio.replace(/^https?:\/\//, "")) : null,
      hasLinkedIn: profile.links?.linkedin ? bodyText.includes(profile.links.linkedin.split("/").pop()) : null,
      hasGitHub: profile.links?.github_personal ? bodyText.includes(profile.links.github_personal.replace(/^https?:\/\//, "")) : null,
      hasCertificates: Array.isArray(profile.certifications)
        ? profile.certifications.filter((c) => bodyText.toLowerCase().includes(c.name.toLowerCase())).length
        : 0,
    };

    const reportPath = path.join(REPORTS_DIR, "sync_report.json");
    saveJson(reportPath, report);
    console.log("\n=== HASIL SYNC PROFIL GLINTS ===");
    console.log(JSON.stringify(report, null, 2));
    console.log(`\nLaporan tersimpan: ${reportPath}`);
  } finally {
    await ctx.close();
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  switch (cmd) {
    case "login":
      await cmdLogin();
      break;
    case "audit":
      await cmdAudit();
      break;
    case "sync":
      await cmdSync(args);
      break;
    case "fill-bio":
      await cmdFillBio(args);
      break;
    case "search":
      await cmdSearch(args);
      break;
    case "search-all":
      await cmdSearch({ ...args, all: true });
      break;
    case "search-apis":
      await runApiSearch(args);
      break;
    case "tracker":
      cmdTracker(args);
      break;
    case "mark":
      cmdMark(args);
      break;
    case "open":
      await cmdOpen(args);
      break;
    case "dashboard":
      await startDashboardServer(Number(args.port || 3847));
      break;
    default:
      console.log(`
Glints Local CLI (Playwright + Chrome — tanpa sniff API / tanpa token extraction)

Perintah:
  node glints_cli.mjs login
  node glints_cli.mjs audit
  node glints_cli.mjs sync [--only bio,resume,education,skills,portfolio,certificates] [--force-resume]
  node glints_cli.mjs fill-bio [--auto-save]
  node glints_cli.mjs search [--role "Posisi"] [--min-salary 5000000] [--location "All Cities/Provinces"] [--remote] [--scrolls 3] [--limit 25]
  node glints_cli.mjs search-all [--remote] [--hide-unknown-salary]
  node glints_cli.mjs search-apis [--role "Posisi"] [--limit 25]
  node glints_cli.mjs tracker [--status new|shortlisted|applied|skipped|interview]
  node glints_cli.mjs mark <id> <status> [--note "..."]
  node glints_cli.mjs open <id-atau-url> [--start-apply]
  node glints_cli.mjs dashboard [--port 3847]
`);
  }
}

main().catch((err) => {
  log("ERROR", "main", err.message, { stack: err.stack?.split("\n").slice(0, 4) });
  process.exit(1);
});
