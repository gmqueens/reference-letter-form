// Reference letter request backend (Cloudflare Worker).
//
// POST /submit   multipart form from the GitHub Pages form. Saves the files and
//                answers to Dropbox and drops a note in the Obsidian inbox folder.
// GET  /inbox    (Obsidian plugin) list notes waiting to be imported.
// POST /inbox/ack (Obsidian plugin) mark notes as imported.
//
// Secrets (set with `wrangler secret put`):
//   DROPBOX_APP_KEY, DROPBOX_APP_SECRET, DROPBOX_REFRESH_TOKEN
//   PLUGIN_KEY      shared secret the Obsidian plugin sends
// Vars (wrangler.toml):
//   ALLOWED_ORIGIN  the GitHub Pages origin, e.g. https://gmqueens.github.io
//   OWNER_NAME      shown in the student's confirmation
//
// Dropbox layout (inside the app folder, Dropbox/Apps/<app name>/):
//   Requests/<first deadline> <Student>/{CV, transcript, extra, answers.md}
//   Obsidian inbox/<first deadline> <Student>.md
//   Obsidian inbox/imported/...

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const REQUESTS = "/Requests";
const INBOX = "/Obsidian inbox";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      if (url.pathname === "/submit" && req.method === "POST") return await submit(req, env, cors);
      if (url.pathname === "/inbox" && req.method === "GET") return await inboxList(req, env);
      if (url.pathname === "/inbox/ack" && req.method === "POST") return await inboxAck(req, env);
      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      console.error("FAILED: " + err.message);
      // `detail` is not shown to students; it names the failing step and Dropbox's error code (never a key).
      return json({ error: "Something went wrong saving your request. Please try again, or email your documents instead.", detail: err.message.slice(0, 300) }, 500, cors);
    }
  },
};

// ---------- submit ----------

async function submit(req, env, cors) {
  const origin = req.headers.get("Origin");
  if (env.ALLOWED_ORIGIN && origin !== env.ALLOWED_ORIGIN) return json({ error: "Forbidden" }, 403, cors);

  const form = await req.formData();
  if (form.get("website")) return json({ ok: true }, 200, cors); // honeypot: bots fill hidden field

  const s = (k) => String(form.get(k) || "").trim();
  const data = {
    name: s("name"), email: s("email"), pronouns: s("pronouns"), program: s("program"), grad: s("grad"),
    kind: s("kind"), asks: s("asks"), courses: s("courses"), projects: s("projects"), moment: s("moment"),
    strengths: s("strengths"), why: s("why"), explain: s("explain"), other: s("other"),
    relationship: form.getAll("rel").map(String),
    entries: parseEntries(s("entries")),
  };

  const missing = [];
  for (const [k, label] of [["name", "name"], ["email", "email"], ["program", "program"], ["strengths", "strengths"], ["why", "why"]])
    if (!data[k]) missing.push(label);
  if (!data.entries.length) missing.push("programs and deadlines");
  const cv = form.get("cv"), transcript = form.get("transcript"), extra = form.get("extra");
  if (!isFile(cv)) missing.push("CV");
  if (!isFile(transcript)) missing.push("transcript");
  if (missing.length) return json({ error: "Missing: " + missing.join(", ") }, 400, cors);
  for (const f of [cv, transcript, extra]) if (isFile(f) && f.size > MAX_FILE_BYTES)
    return json({ error: `${f.name} is larger than 20 MB.` }, 400, cors);

  data.entries.sort((a, b) => a.date.localeCompare(b.date));
  const first = data.entries[0].date;
  const folderName = `${first} ${safe(data.name)}`;
  const folder = `${REQUESTS}/${folderName}`;

  const token = await dropboxToken(env);
  const files = [];
  for (const [f, label] of [[cv, "CV"], [transcript, "Transcript"], [extra, "Extra"]]) {
    if (!isFile(f)) continue;
    const name = `${label} - ${safe(f.name)}`;
    const saved = await dbxUpload(token, `${folder}/${name}`, await f.arrayBuffer());
    files.push(saved.name);
  }

  const note = buildNote(data, folderName, files);
  await dbxUpload(token, `${folder}/answers.md`, new TextEncoder().encode(note));
  await dbxUpload(token, `${INBOX}/${folderName}.md`, new TextEncoder().encode(note));

  // Calendar: added once we know which account renCal syncs with.
  // await addDeadlines(env, data);

  return json({ ok: true, message: `Thanks, ${data.name.split(" ")[0]}. ${env.OWNER_NAME || "Your professor"} has your request.` }, 200, cors);
}

function parseEntries(raw) {
  try {
    const arr = JSON.parse(raw || "[]");
    return arr
      .map((e) => ({ name: String(e.name || "").trim(), date: String(e.date || ""), how: String(e.how || ""), url: String(e.url || "").trim() }))
      .filter((e) => e.name && /^\d{4}-\d{2}-\d{2}$/.test(e.date))
      .slice(0, 20);
  } catch { return []; }
}

function buildNote(d, folderName, files) {
  const first = d.entries[0].date;
  const due = new Date(first + "T12:00:00Z");
  due.setUTCDate(due.getUTCDate() - 7);
  const dueIso = due.toISOString().slice(0, 10);
  const sec = (title, v) => (v ? `\n## ${title}\n${v}\n` : "");
  return [
    "---",
    `student: "${d.name.replace(/"/g, "'")}"`,
    `email: ${d.email}`,
    `pronouns: "${(d.pronouns || "not given").replace(/"/g, "'")}"`,
    `type: ${d.kind}`,
    `first_deadline: ${first}`,
    `status: to write`,
    `submitted: ${new Date().toISOString().slice(0, 10)}`,
    "---",
    "",
    `- [ ] Write reference letter for ${d.name} 📅 ${dueIso}`,
    "",
    "## Where it goes",
    ...d.entries.map((e) => `- ${e.name} · due ${e.date} · ${e.how}${e.url ? " · " + e.url : ""}`),
    "",
    `## Student`,
    `${d.program}${d.grad ? " · graduating " + d.grad : ""}`,
    "",
    ...(d.relationship.length ? ["## How we know each other", d.relationship.join(", ")] : []),
    sec("Courses and grades", d.courses),
    sec("Projects and research", d.projects),
    sec("Proud of", d.moment),
    sec("Strengths to highlight", d.strengths),
    sec("Why this opportunity", d.why),
    sec("To address", d.explain),
    sec("Other achievements", d.other),
    sec("Program asks writers to address", d.asks),
    "## Files (Dropbox)",
    ...files.map((f) => `- Apps/…/Requests/${folderName}/${f}`),
    "",
  ].join("\n");
}

// ---------- Obsidian inbox ----------

// Tolerate stray whitespace, newlines or quotes picked up when pasting the key.
const cleanKey = (k) => String(k || "").trim().replace(/^["']+|["']+$/g, "").trim();

function pluginAuthorized(req, env) {
  const expected = cleanKey(env.PLUGIN_KEY);
  const given = cleanKey((req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""));
  return expected.length > 0 && given === expected;
}

async function inboxList(req, env) {
  if (!cleanKey(env.PLUGIN_KEY)) return json({ error: "Unauthorized", detail: "PLUGIN_KEY is not set on the Worker" }, 401);
  if (!pluginAuthorized(req, env)) return json({ error: "Unauthorized", detail: "key does not match PLUGIN_KEY" }, 401);
  const token = await dropboxToken(env);
  const list = await dbxApi(token, "files/list_folder", { path: INBOX });
  const notes = [];
  for (const e of list.entries.filter((x) => x[".tag"] === "file" && x.name.endsWith(".md"))) {
    notes.push({ name: e.name, content: await dbxDownload(token, e.path_lower) });
  }
  return json({ notes });
}

async function inboxAck(req, env) {
  if (!pluginAuthorized(req, env)) return json({ error: "Unauthorized" }, 401);
  const { names = [] } = await req.json();
  const token = await dropboxToken(env);
  for (const name of names.slice(0, 50)) {
    const n = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").trim(); // same characters as safe(), no length cut
    await dbxApi(token, "files/move_v2", { from_path: `${INBOX}/${n}`, to_path: `${INBOX}/imported/${n}`, autorename: true });
  }
  return json({ ok: true });
}

// ---------- Dropbox ----------

async function dropboxToken(env) {
  const res = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", refresh_token: env.DROPBOX_REFRESH_TOKEN,
      client_id: env.DROPBOX_APP_KEY, client_secret: env.DROPBOX_APP_SECRET,
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Dropbox token: ${res.status} ${body.error || ""} ${body.error_description || ""}`.trim());
  }
  return (await res.json()).access_token;
}

// Dropbox-API-Arg must be ASCII: escape everything else as \uXXXX.
const apiArg = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

async function dbxUpload(token, path, body) {
  const res = await fetch("https://content.dropboxapi.com/2/files/upload", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": apiArg({ path, mode: "add", autorename: true }) },
    body,
  });
  if (!res.ok) throw new Error("Dropbox upload: " + (await res.text()));
  return res.json();
}

async function dbxDownload(token, path) {
  const res = await fetch("https://content.dropboxapi.com/2/files/download", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Dropbox-API-Arg": apiArg({ path }) },
  });
  if (!res.ok) throw new Error("Dropbox download: " + (await res.text()));
  return res.text();
}

async function dbxApi(token, endpoint, body) {
  const res = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    if (endpoint === "files/list_folder" && t.includes("not_found")) return { entries: [] };
    throw new Error(`Dropbox ${endpoint}: ${t}`);
  }
  return res.json();
}

// ---------- helpers ----------

const isFile = (f) => f && typeof f === "object" && "arrayBuffer" in f && f.size > 0;
const safe = (s) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, 120) || "untitled";

function corsHeaders(req, env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...headers } });
}
