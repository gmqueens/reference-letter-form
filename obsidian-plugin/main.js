// Reference Letter Inbox: pulls new requests from the form's backend into the vault.
// Runs when Obsidian opens, every 30 minutes, and from the command palette.
// For each request it also:
//   - adds a task (with due date and link) under a heading in your task list note
//   - writes an .ics calendar file (one all-day event per deadline + the write-by date)
const { Plugin, PluginSettingTab, Setting, Notice, normalizePath, requestUrl, TFile } = require("obsidian");

const DEFAULTS = {
  workerUrl: "", key: "", folder: "Reference letters",
  taskFile: "00 Tasks/Tasks.md", taskHeading: "## Master List", taskTag: "#students",
  icsFolder: "_attachments", imported: [],
};
const TASK_RE = /^- \[ \] Write reference letter for .*$/m;

module.exports = class ReferenceLetterInbox extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.addSettingTab(new InboxSettings(this.app, this));
    this.addCommand({ id: "import-requests", name: "Import reference letter requests", callback: () => this.importRequests(true) });
    this.addCommand({
      id: "task-and-calendar-for-note", name: "Add task and calendar file for this request note",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== "md") return false;
        if (!checking) this.processNote(f).then((r) => new Notice(this.summary(r)));
        return true;
      },
    });
    this.app.workspace.onLayoutReady(() => this.importRequests(false));
    this.registerInterval(window.setInterval(() => this.importRequests(false), 30 * 60 * 1000));
  }

  async importRequests(manual) {
    if (this.running) { if (manual) new Notice("Reference Letter Inbox: an import is already running."); return; }
    this.running = true;
    try { await this.doImport(manual); } finally { this.running = false; }
  }

  async doImport(manual) {
    const { workerUrl, key, folder } = this.settings;
    if (!workerUrl || !key) { if (manual) new Notice("Reference Letter Inbox: add the backend address and key in settings."); return; }
    const base = workerUrl.replace(/\/$/, "");
    const headers = { Authorization: `Bearer ${key}` };
    try {
      const res = await requestUrl({ url: `${base}/inbox`, headers, throw: false });
      if (res.status === 401) { new Notice("Reference Letter Inbox: the key doesn't match PLUGIN_KEY in Cloudflare."); return; }
      if (res.status !== 200) {
        let detail = ""; try { detail = res.json.detail || res.json.error || ""; } catch (_) {}
        new Notice(`Reference Letter Inbox: the backend answered ${res.status}. ${detail}`.trim(), 15000); return;
      }
      const notes = res.json.notes || [];
      if (!notes.length) { if (manual) new Notice("No new reference letter requests."); return; }
      const dir = normalizePath(folder);
      await this.ensureFolder(dir);
      const done = [], results = [];
      // Each request is identified by its inbox name plus a hash of its content, so a later
      // resubmission with the same name is still imported, and a retry never duplicates one.
      this.settings.imported = (this.settings.imported || []).filter((x) => x && typeof x === "object");
      for (const n of notes) {
        const key = `${n.name}#${hash(n.content)}`;
        let rec = this.settings.imported.find((x) => x.key === key);
        let file = rec && this.app.vault.getAbstractFileByPath(rec.path);
        if (!(file instanceof TFile)) {
          // Characters that break Obsidian links (# ^ [ ] |) are dropped from the file name.
          const safeName = n.name.replace(/[#^\[\]|]/g, "").replace(/\s+/g, " ").trim();
          let path = normalizePath(`${dir}/${safeName}`);
          for (let i = 2; this.app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${dir}/${safeName.replace(/\.md$/, "")} (${i}).md`);
          file = await this.app.vault.create(path, n.content);
          this.settings.imported = this.settings.imported.filter((x) => x.key !== key).concat({ key, path }).slice(-500);
          await this.saveData(this.settings);
        }
        // Safe to repeat: skips the task and .ics if they already exist. Runs before the ack,
        // so a failure here leaves the request in the inbox to retry next time.
        results.push(await this.processNote(file));
        done.push(n.name);
        // Tell the backend after each note, so a dropped connection affects at most one.
        await requestUrl({ url: `${base}/inbox/ack`, method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ names: [n.name] }) });
      }
      if (!results.length) return;
      new Notice(`Imported ${results.length} reference letter request${results.length > 1 ? "s" : ""}. ` + results.map((r) => this.summary(r)).join(" "), 10000);
    } catch (e) {
      console.error("Reference Letter Inbox", e);
      if (manual) new Notice(`Reference Letter Inbox: could not reach ${base}. Check the address. (${e.message || e})`, 15000);
    }
  }

  summary(r) {
    if (r.error) return `${r.error}`;
    return `${r.student}: task ${r.task}, calendar file ${r.ics}.`;
  }

  // Adds the task to the task list and writes the .ics. Safe to run more than once on the same note.
  async processNote(file) {
    const s = this.settings;
    const text = await this.app.vault.read(file);
    const info = parseNote(text);
    if (!info) return { error: `"${file.basename}" doesn't look like a reference letter request.` };
    const result = { student: info.student, task: "already there", ics: "already there" };
    const writeBy = addDays(info.firstDeadline, -7);
    const linkTarget = file.path.replace(/\.md$/, "");

    // 1. Calendar file
    const icsPath = normalizePath(`${s.icsFolder}/${file.basename}.ics`);
    if (!this.app.vault.getAbstractFileByPath(icsPath)) {
      await this.ensureFolder(normalizePath(s.icsFolder));
      await this.app.vault.create(icsPath, buildIcs(info, writeBy, file.basename));
      result.ics = "created";
    }

    // 2. Task in the task list (skip if a line already links to this note)
    const taskFile = this.app.vault.getAbstractFileByPath(normalizePath(s.taskFile));
    let taskInList = false;
    if (taskFile instanceof TFile) {
      const cleanName = info.student.replace(/[\r\n\[\]#|]/g, " ").replace(/\s+/g, " ").trim();
      const line = `- [ ] Write reference letter for ${cleanName} ${s.taskTag} 📅 ${writeBy} [[${linkTarget}|request]]`.replace(/\s+/g, " ");
      await this.app.vault.process(taskFile, (data) => {
        if (data.includes(`[[${linkTarget}|`)) { taskInList = true; return data; }
        const lines = data.split("\n");
        const h = lines.findIndex((l) => l.trim() === s.taskHeading.trim());
        if (h === -1) return data;
        lines.splice(h + 1, 0, line);
        taskInList = true; result.task = "added";
        return lines.join("\n");
      });
    }
    if (!taskInList) result.task = `kept in the note (no "${s.taskHeading}" in ${s.taskFile})`;

    // 3. Update the note: drop its own checkbox if the task is in the list, link the task list and the .ics
    await this.app.vault.process(file, (data) => {
      let out = data;
      if (taskInList) out = out.replace(TASK_RE, `Task: in [[${s.taskFile.replace(/\.md$/, "")}]], due ${writeBy}`);
      if (!out.includes(`${file.basename}.ics]]`)) {
        out = out.replace(/^(---[\s\S]*?\n---\n)/, `$1\nCalendar: [[${icsPath}]] (open it to add the deadlines to your calendar)\n`);
      }
      return out;
    });
    return result;
  }

  async ensureFolder(dir) {
    const parts = dir.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      if (p && !this.app.vault.getAbstractFileByPath(p)) await this.app.vault.createFolder(p);
    }
  }
};

function hash(str) { // FNV-1a, enough to tell submissions apart
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16);
}

// ---------- note parsing ----------

function parseNote(text) {
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return null;
  const field = (k) => { const m = fm[1].match(new RegExp(`^${k}:\\s*(.*)$`, "m")); return m ? m[1].trim().replace(/^"|"$/g, "") : ""; };
  const student = field("student"), firstDeadline = field("first_deadline");
  if (!student || !/^\d{4}-\d{2}-\d{2}$/.test(firstDeadline)) return null;
  const entries = [];
  const sec = text.match(/## Where it goes\n([\s\S]*?)(\n## |\n*$)/);
  if (sec) for (const l of sec[1].split("\n")) {
    const m = l.match(/^- (.*?) · due (\d{4}-\d{2}-\d{2}) · (.*?)(?: · (https?:\S+))?$/);
    if (m) entries.push({ name: m[1], date: m[2], how: m[3], url: m[4] || "" });
  }
  if (!entries.length) entries.push({ name: "first deadline", date: firstDeadline, how: "", url: "" });
  return { student, firstDeadline, entries };
}

// ---------- calendar file (RFC 5545) ----------

function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const ymd = (iso) => iso.replace(/-/g, "");
const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
function fold(line) { // lines longer than 75 octets are folded
  const out = []; let cur = "";
  for (const ch of line) {
    if (new TextEncoder().encode(cur + ch).length > 75) { out.push(cur); cur = " " + ch; } else cur += ch;
  }
  out.push(cur); return out.join("\r\n");
}
function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60); }

function buildIcs(info, writeBy, baseName) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const uidBase = slug(baseName) || "request";
  const event = (uid, date, summary, description, alarm) => [
    "BEGIN:VEVENT",
    `UID:${uid}@reference-letter-form`,
    `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${ymd(date)}`,
    `DTEND;VALUE=DATE:${ymd(addDays(date, 1))}`,
    `SUMMARY:${esc(summary)}`,
    description ? `DESCRIPTION:${esc(description)}` : null,
    "TRANSP:TRANSPARENT",
    ...(alarm ? ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${esc(summary)}`, "TRIGGER:-P2D", "END:VALARM"] : []),
    "END:VEVENT",
  ].filter(Boolean);
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Reference Letter Form//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    ...event(`${uidBase}-write-by`, writeBy, `Write reference letter: ${info.student}`,
      `Letter for ${info.student}. First deadline ${info.firstDeadline}.`, true),
    ...info.entries.flatMap((e, i) => event(`${uidBase}-deadline-${i + 1}`, e.date, `Letter due: ${info.student} – ${e.name}`,
      [e.how && `Submit via: ${e.how}`, e.url].filter(Boolean).join("\n"), false)),
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

// ---------- settings ----------

class InboxSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this; containerEl.empty();
    const s = this.plugin.settings, save = () => this.plugin.saveData(s);
    const text = (name, desc, key, opts = {}) => new Setting(containerEl).setName(name).setDesc(desc).addText((t) => {
      if (opts.password) t.inputEl.type = "password";
      t.setValue(s[key]).onChange(async (v) => { s[key] = v.trim() || (opts.keepDefault ? DEFAULTS[key] : ""); await save(); });
    });
    text("Backend address", "The Cloudflare Worker address, e.g. https://reference-letter-form.yourname.workers.dev", "workerUrl");
    text("Key", "The PLUGIN_KEY secret set on the Worker.", "key", { password: true });
    text("Folder", "Where new request notes go in this vault.", "folder", { keepDefault: true });
    text("Task list note", "The note that gets a task for each request.", "taskFile", { keepDefault: true });
    text("Task list heading", "New tasks go directly under this heading.", "taskHeading", { keepDefault: true });
    text("Task tag", "Added to each task.", "taskTag");
    text("Calendar file folder", "Where the .ics files are saved.", "icsFolder", { keepDefault: true });
  }
}

module.exports._test = { parseNote, buildIcs, addDays };
