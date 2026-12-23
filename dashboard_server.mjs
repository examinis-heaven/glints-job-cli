import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "dashboard", "index.html");
const PROFILE_JSON = path.join(__dirname, "profile.json");
const TRACKER_JSON = path.join(__dirname, "tracker.json");
const PREP_JSON = path.join(__dirname, "interview_prep.json");
const PREP_EXAMPLE_JSON = path.join(__dirname, "interview_prep.example.json");
const SHORTLIST_JSON = path.join(__dirname, "reports", "shortlist.json");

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

export function startDashboardServer(port = 3847) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = fs.readFileSync(HTML_PATH, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/data") {
        const profile = loadJson(PROFILE_JSON, {});
        const tracker = loadJson(TRACKER_JSON, { jobs: {} });
        const shortlist = loadJson(SHORTLIST_JSON, []);
        const prep = loadJson(PREP_JSON, loadJson(PREP_EXAMPLE_JSON, { sections: [] }));
        sendJson(res, 200, {
          profile: {
            name: profile.name || "Kandidat",
            headline: profile.headline || "",
            location: profile.location || "",
            email: profile.email || "",
            phone: profile.phone || "",
            bio: profile.bio || "",
            skills: profile.skills || [],
            experiences: profile.experiences || [],
            education: profile.education || [],
            certifications: profile.certifications || [],
            preferences: profile.preferences || {},
          },
          jobs: Object.values(tracker.jobs || {}),
          shortlistCount: shortlist.length,
          interviewPrep: prep,
        });
        return;
      }

      if (req.method === "POST" && pathname.startsWith("/api/jobs/")) {
        const id = decodeURIComponent(pathname.replace("/api/jobs/", ""));
        const body = await readBody(req);
        const tracker = loadJson(TRACKER_JSON, { jobs: {} });
        if (!tracker.jobs[id]) {
          sendJson(res, 404, { error: "Job not found" });
          return;
        }
        const allowed = ["status", "note", "company_notes", "interview_script", "interview_date"];
        for (const k of allowed) {
          if (body[k] !== undefined) tracker.jobs[id][k] = body[k];
        }
        tracker.jobs[id].updatedAt = new Date().toISOString();
        saveJson(TRACKER_JSON, tracker);
        sendJson(res, 200, { ok: true, job: tracker.jobs[id] });
        return;
      }

      if (req.method === "POST" && pathname === "/api/interview-prep") {
        const body = await readBody(req);
        const current = loadJson(PREP_JSON, { updatedAt: "", sections: [] });
        current.updatedAt = new Date().toISOString();
        if (Array.isArray(body.sections)) current.sections = body.sections;
        saveJson(PREP_JSON, current);
        sendJson(res, 200, { ok: true, interviewPrep: current });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${port}`;
      console.log(`\n[dashboard] Berjalan di: ${url}`);
      console.log(`[dashboard] Tekan Ctrl+C untuk menghentikan server.`);
      resolve({ server, url });
    });
  });
}

// Allow direct execution: node dashboard_server.mjs [--port 3847]
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const portIdx = process.argv.indexOf("--port");
  const port = portIdx !== -1 && process.argv[portIdx + 1] ? Number(process.argv[portIdx + 1]) : 3847;
  startDashboardServer(port);
}
