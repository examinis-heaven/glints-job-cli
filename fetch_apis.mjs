import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_JSON = path.join(__dirname, "profile.json");
const TRACKER_JSON = path.join(__dirname, "tracker.json");
const REPORTS_DIR = path.join(__dirname, "reports");
fs.mkdirSync(REPORTS_DIR, { recursive: true });

function loadJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function saveJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function shortHash(str) {
  return crypto.createHash("sha256").update(String(str)).digest("hex").slice(0, 8);
}

function scoreGenericJob(job, profile) {
  const hay = `${job.title} ${job.company} ${job.location} ${job.tags || ""}`.toLowerCase();
  const excludes = (profile.preferences?.exclude_keywords || []).map((k) => String(k).toLowerCase());
  for (const bad of excludes) {
    if (bad && hay.includes(bad)) return { score: -100, matched: [] };
  }

  let score = 0;
  const matched = [];

  for (const role of profile.preferences?.target_roles || []) {
    if (role && hay.includes(role.toLowerCase())) {
      score += 20;
      matched.push(`role:${role}`);
      break;
    }
  }

  for (const skill of profile.skills || []) {
    const s = String(skill).toLowerCase();
    if (s.length >= 2 && hay.includes(s)) {
      score += 8;
      matched.push(skill);
    }
  }

  if (/remote|worldwide|anywhere|wfh/i.test(hay)) {
    score += 10;
    matched.push("remote");
  }
  if (/indonesia|jakarta|surabaya|bandung|yogyakarta|semarang|jawa/i.test(hay)) {
    score += 10;
    matched.push("indonesia");
  }

  return { score, matched: [...new Set(matched)].slice(0, 8) };
}

async function fetchJsonSafe(url, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: controller.signal,
      headers: {
        "User-Agent": "glints-job-cli/1.0 (personal job search tool)",
        Accept: "application/json",
        ...(opts.headers || {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemotive(query) {
  const url = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(query)}&limit=30`;
  const data = await fetchJsonSafe(url);
  return (data.jobs || []).map((j) => ({
    source: "remotive",
    title: j.title || "",
    company: j.company_name || "",
    location: j.candidate_required_location || "Remote",
    salaryRaw: j.salary || "Not disclosed",
    tags: (j.tags || []).join(" "),
    url: j.url || "",
  }));
}

async function fetchRemoteOK() {
  const data = await fetchJsonSafe("https://remoteok.com/api");
  if (!Array.isArray(data)) return [];
  return data
    .slice(1)
    .filter((j) => j && j.position && j.url)
    .map((j) => ({
      source: "remoteok",
      title: j.position || "",
      company: j.company || "",
      location: j.location || "Remote",
      salaryRaw:
        j.salary_min && j.salary_max
          ? `$${Number(j.salary_min).toLocaleString("en-US")} - $${Number(j.salary_max).toLocaleString("en-US")}/yr`
          : "Not disclosed",
      tags: (j.tags || []).join(" "),
      url: j.url || "",
    }));
}

async function fetchArbeitnow() {
  const data = await fetchJsonSafe("https://www.arbeitnow.com/api/job-board-api");
  return (data.data || []).map((j) => ({
    source: "arbeitnow",
    title: j.title || "",
    company: j.company_name || "",
    location: j.remote ? `Remote (${j.location || "Global"})` : j.location || "",
    salaryRaw: "Not disclosed",
    tags: (j.tags || []).join(" "),
    url: j.url || "",
  }));
}

async function fetchAdzuna(query) {
  const appId = process.env.ADZUNA_APP_ID;
  const appKey = process.env.ADZUNA_APP_KEY;
  if (!appId || !appKey) {
    console.log("[api:adzuna] Dilewati (set ADZUNA_APP_ID & ADZUNA_APP_KEY di .env untuk aktifkan)");
    return [];
  }
  const url = `https://api.adzuna.com/v1/api/jobs/id/search/1?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}&results_per_page=25&what=${encodeURIComponent(query)}`;
  const data = await fetchJsonSafe(url);
  return (data.results || []).map((j) => ({
    source: "adzuna",
    title: j.title || "",
    company: j.company?.display_name || "",
    location: j.location?.display_name || "Indonesia",
    salaryRaw:
      j.salary_min && j.salary_max
        ? `Rp ${Math.round(j.salary_min).toLocaleString("id-ID")} - ${Math.round(j.salary_max).toLocaleString("id-ID")}`
        : "Not disclosed",
    tags: j.category?.label || "",
    url: j.redirect_url || "",
  }));
}

async function fetchJooble(query) {
  const apiKey = process.env.JOOBLE_API_KEY;
  if (!apiKey) {
    console.log("[api:jooble] Dilewati (set JOOBLE_API_KEY di .env untuk aktifkan)");
    return [];
  }
  const url = `https://jooble.org/api/${encodeURIComponent(apiKey)}`;
  const data = await fetchJsonSafe(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keywords: query, location: "Indonesia" }),
  });
  return (data.jobs || []).map((j) => ({
    source: "jooble",
    title: j.title || "",
    company: j.company || "",
    location: j.location || "Indonesia",
    salaryRaw: j.salary || "Not disclosed",
    tags: j.snippet || "",
    url: j.link || "",
  }));
}

export async function runApiSearch(args = {}) {
  const profile = loadJson(PROFILE_JSON, {});
  const tracker = loadJson(TRACKER_JSON, { jobs: {} });
  const query = args.role || (profile.preferences?.target_roles || ["developer"])[0] || "developer";
  const rawMode = Boolean(args.raw || args.all);
  const maxItems = rawMode ? 500 : Math.max(5, Number(args.limit || 25));

  console.log(`\n[search-apis] Query utama: "${query}" | Mode tanpa filter: ${rawMode}`);

  const sources = [
    ["remotive", () => fetchRemotive(query)],
    ["remoteok", () => fetchRemoteOK()],
    ["arbeitnow", () => fetchArbeitnow()],
    ["adzuna", () => fetchAdzuna(query)],
    ["jooble", () => fetchJooble(query)],
  ];

  const allRaw = [];
  const summary = {};

  for (const [name, fn] of sources) {
    try {
      const rows = await fn();
      summary[name] = rows.length;
      console.log(`[api:${name}] Berhasil menarik ${rows.length} lowongan`);
      allRaw.push(...rows);
    } catch (e) {
      summary[name] = `ERROR: ${e.message}`;
      console.log(`[api:${name}] Gagal: ${e.message}`);
    }
  }

  const matchedJobs = [];
  const seenUrls = new Set();

  for (const j of allRaw) {
    if (!j.url || !j.title || seenUrls.has(j.url)) continue;
    seenUrls.add(j.url);

    const { score, matched } = scoreGenericJob(j, profile);
    if (!rawMode && score < 16) continue; // Keep only relevant matches unless --raw/--all

    const id = `${j.source.slice(0, 2)}${shortHash(j.url)}`;
    const entry = {
      id,
      source: j.source,
      title: j.title.trim(),
      company: j.company.trim(),
      location: j.location.trim(),
      salaryRaw: j.salaryRaw || "Not disclosed",
      score,
      matched,
      url: j.url,
      status: tracker.jobs[id]?.status || "new",
      note: tracker.jobs[id]?.note || `[${j.source}]`,
      foundAt: tracker.jobs[id]?.foundAt || new Date().toISOString(),
    };
    matchedJobs.push(entry);
    if (!tracker.jobs[id]) tracker.jobs[id] = entry;
  }

  matchedJobs.sort((a, b) => b.score - a.score);
  const top = matchedJobs.slice(0, maxItems);

  saveJson(TRACKER_JSON, tracker);
  const jsonOut = path.join(REPORTS_DIR, "api_jobs.json");
  const mdOut = path.join(REPORTS_DIR, "api_jobs.md");
  saveJson(jsonOut, { summary, count: top.length, jobs: top });

  const mdLines = [
    `# Hasil Pencarian Multi-API Lowongan`,
    ``,
    `- **Query:** ${query}`,
    `- **Sumber:** ${Object.entries(summary).map(([k, v]) => `${k}=${v}`).join(", ")}`,
    `- **Lolos Skor Kecocokan:** ${matchedJobs.length} (ditampilkan ${top.length})`,
    ``,
    `| # | ID | Sumber | Skor | Posisi | Perusahaan | Gaji | Lokasi | Link |`,
    `|---|---|---|---|---|---|---|---|---|`,
    ...top.map(
      (j, i) =>
        `| ${i + 1} | \`${j.id}\` | ${j.source} | ${j.score} | ${j.title.replace(/\|/g, "/")} | ${j.company.replace(/\|/g, "/")} | ${j.salaryRaw.replace(/\|/g, "/")} | ${j.location.replace(/\|/g, "/")} | [Buka](${j.url}) |`
    ),
  ];
  fs.writeFileSync(mdOut, mdLines.join("\n"), "utf8");

  console.log(`\n=== MULTI-API COCOK: ${matchedJobs.length} (Top ${top.length}) ===`);
  top.slice(0, 12).forEach((j, i) => {
    console.log(`${String(i + 1).padStart(2, " ")}. [${j.id}] [${j.source}] (skor ${j.score}) ${j.title} — ${j.company} | ${j.salaryRaw} | ${j.location}`);
  });
  console.log(`\nTersimpan:\n  - ${jsonOut}\n  - ${mdOut}\n  - ${TRACKER_JSON}`);
}
