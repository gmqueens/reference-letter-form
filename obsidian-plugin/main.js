// Reference Letter Inbox: pulls new requests from the form's backend into the vault.
// Runs when Obsidian opens, every 30 minutes, and from the command palette.
const { Plugin, PluginSettingTab, Setting, Notice, normalizePath, requestUrl } = require("obsidian");

const DEFAULTS = { workerUrl: "", key: "", folder: "Reference letters" };

module.exports = class ReferenceLetterInbox extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.addSettingTab(new InboxSettings(this.app, this));
    this.addCommand({ id: "import-requests", name: "Import reference letter requests", callback: () => this.importRequests(true) });
    this.app.workspace.onLayoutReady(() => this.importRequests(false));
    this.registerInterval(window.setInterval(() => this.importRequests(false), 30 * 60 * 1000));
  }

  async importRequests(manual) {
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
      if (!this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir);
      const done = [];
      for (const n of notes) {
        let path = normalizePath(`${dir}/${n.name}`);
        for (let i = 2; this.app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${dir}/${n.name.replace(/\.md$/, "")} (${i}).md`);
        await this.app.vault.create(path, n.content);
        done.push(n.name);
      }
      await requestUrl({ url: `${base}/inbox/ack`, method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ names: done }) });
      new Notice(`Imported ${done.length} reference letter request${done.length > 1 ? "s" : ""}.`);
    } catch (e) {
      console.error("Reference Letter Inbox", e);
      if (manual) new Notice(`Reference Letter Inbox: could not reach ${base}. Check the address. (${e.message || e})`, 15000);
    }
  }
};

class InboxSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this; containerEl.empty();
    const s = this.plugin.settings, save = () => this.plugin.saveData(s);
    new Setting(containerEl).setName("Backend address").setDesc("The Cloudflare Worker address, e.g. https://reference-letter-form.yourname.workers.dev")
      .addText((t) => t.setValue(s.workerUrl).onChange(async (v) => { s.workerUrl = v.trim(); await save(); }));
    new Setting(containerEl).setName("Key").setDesc("The PLUGIN_KEY secret set on the Worker.")
      .addText((t) => { t.inputEl.type = "password"; t.setValue(s.key).onChange(async (v) => { s.key = v.trim(); await save(); }); });
    new Setting(containerEl).setName("Folder").setDesc("Where new request notes go in this vault.")
      .addText((t) => t.setValue(s.folder).onChange(async (v) => { s.folder = v.trim() || DEFAULTS.folder; await save(); }));
  }
}
