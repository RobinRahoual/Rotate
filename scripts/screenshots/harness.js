/*
 * Banc de capture : charge le panneau réel du plugin (plugin/index.html,
 * style.css, main.js et src/) dans un navigateur, avec des imitations de UXP,
 * de l'API Premiere et du système de fichiers. Les rushs sont de vraies
 * vidéos MP4 (générées par ffmpeg) gardées en mémoire : toute la logique de
 * rotation du plugin s'exécute pour de vrai sur ces octets.
 */
(function () {
  "use strict";

  const params = new URLSearchParams(location.search);
  const scenario = params.get("scenario") || "idle";

  function getSync(url, binary) {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, false);
    if (binary) xhr.overrideMimeType("text/plain; charset=x-user-defined");
    xhr.send();
    if (xhr.status !== 200) throw new Error(`${url} : ${xhr.status}`);
    if (!binary) return xhr.responseText;
    const text = xhr.responseText;
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
    return bytes;
  }

  /* ---------- Marquage du panneau ---------- */
  const markup = getSync("/plugin/index.html");
  const body = /<body>([\s\S]*)<\/body>/.exec(markup)[1].replace(/<script[\s\S]*?<\/script>/g, "");
  document.body.insertAdjacentHTML("afterbegin", body);

  /* ---------- Fichiers en mémoire ---------- */
  const rushBytes = getSync("/__samples/rush.mp4", true);
  const proxyBytes = getSync("/__samples/proxy.mp4", true);
  const files = new Map(); // chemin -> Uint8Array
  const dirs = new Set();
  const fds = new Map();
  let nextFd = 3;

  const RUSH_DIR = "D:\\Tournage\\Jour 1";
  const NAMES = Array.from({ length: 12 }, (_, i) => `C${String(i + 1).padStart(4, "0")}.MP4`);
  NAMES.forEach((n) => files.set(`${RUSH_DIR}\\${n}`, rushBytes.slice()));
  dirs.add(RUSH_DIR);
  files.set("D:\\Presets\\Proxy vertical 720x1280.epr", new TextEncoder().encode("<ExporterFileType>1299148630</ExporterFileType>"));

  const enoent = (p) => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
  const fakeFs = {
    async open(p, flags) {
      if (!files.has(p)) {
        if (String(flags).startsWith("w")) files.set(p, new Uint8Array(0));
        else throw enoent(p);
      }
      const fd = nextFd++;
      fds.set(fd, p);
      return fd;
    },
    async close(fd) { fds.delete(fd); return 0; },
    async lstat(p) {
      if (files.has(p)) return { size: files.get(p).length, isFile: () => true, isDirectory: () => false };
      if (dirs.has(p)) return { size: 0, isFile: () => false, isDirectory: () => true };
      throw enoent(p);
    },
    async read(fd, buffer, offset, length, position) {
      const data = files.get(fds.get(fd));
      const n = Math.max(0, Math.min(length, data.length - position));
      new Uint8Array(buffer).set(data.subarray(position, position + n), offset);
      return { bytesRead: n, buffer };
    },
    async write(fd, buffer, offset, length, position) {
      const data = files.get(fds.get(fd));
      data.set(new Uint8Array(buffer, offset, length), position);
      return { bytesWritten: length, buffer };
    },
    async readFile(p, options) {
      if (!files.has(p)) throw enoent(p);
      const data = files.get(p);
      return options && options.encoding ? new TextDecoder().decode(data) : data.buffer.slice(0);
    },
    async writeFile(p, data) { files.set(p, typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data)); },
    async mkdir(p) { dirs.add(p); },
    async readdir(p) {
      const prefix = p.endsWith("\\") ? p : `${p}\\`;
      return [...files.keys()].filter((f) => f.startsWith(prefix) && !f.slice(prefix.length).includes("\\")).map((f) => f.slice(prefix.length));
    },
    async unlink(p) { files.delete(p); },
  };

  /* ---------- Premiere simulé ---------- */
  let refreshDelay = Number(params.get("refreshDelay") || 0);
  let blockAt = params.has("blockAt") ? Number(params.get("blockAt")) : -1;
  let refreshCount = 0;
  const encodes = [];
  const clips = NAMES.map((name) => ({
    name,
    type: 1,
    async getMediaFilePath() { return `${RUSH_DIR}\\${name}`; },
    async refreshMedia() {
      const n = refreshCount++;
      if (n === blockAt) await new Promise(() => {}); // on fige le plugin au milieu de la série
      await new Promise((r) => setTimeout(r, refreshDelay));
      return true;
    },
    async hasProxy() { return false; },
    async getProxyPath() { return ""; },
    async attachProxy() { return true; },
    async changeMediaFilePath() { return true; },
    createSetOfflineAction() { return {}; },
  }));
  const project = {
    async getRootItem() { return { name: "root", type: 3, async getItems() { return clips; } }; },
    lockedAccess(fn) { fn(); },
    executeTransaction(fn) { fn({ addAction() {} }); return true; },
  };
  const ppro = {
    Project: { async getActiveProject() { return project; } },
    ProjectUtils: { async getSelection() { return { async getItems() { return clips; } }; } },
    ProjectItem: { TYPE_CLIP: 1, TYPE_BIN: 2, TYPE_ROOT: 3, TYPE_FILE: 4 },
    FolderItem: { cast: (x) => x },
    ClipProjectItem: { cast: (x) => x },
    EncoderManager: {
      EVENT_RENDER_COMPLETE: "complete",
      getManager: () => ({
        async encodeProjectItem(clip, out) { encodes.push(out); return true; },
        async encodeFile() { return true; },
      }),
    },
    EventManager: { addEventListener() {} },
    TickTime: { createWithSeconds: (s) => s },
  };

  const uxp = {
    entrypoints: { setup() {} },
    storage: { localFileSystem: {} },
    shell: { async openExternal() { return ""; } },
    pluginManager: { plugins: new Set() },
    host: { name: "Premiere Pro", version: "26.5.2" },
  };
  document.theme = { getCurrent: () => "darkest", onUpdated: { addListener() {} } };

  // Fenêtres modales UXP : vraies <dialog>, avec une barre de titre.
  HTMLDialogElement.prototype.uxpShowModal = function (options = {}) {
    const dialog = this;
    const content = document.createElement("div");
    content.className = "uxp-content";
    while (dialog.firstChild) content.appendChild(dialog.firstChild);
    const title = document.createElement("div");
    title.className = "uxp-title";
    title.textContent = options.title || "";
    dialog.append(title, content);
    if (options.size) {
      dialog.style.width = `${options.size.width}px`;
      dialog.style.height = `${options.size.height}px`;
    }
    return new Promise((resolve) => {
      dialog.close = (value) => { HTMLDialogElement.prototype.close.call(dialog); resolve(value); };
      dialog.showModal();
    });
  };

  // Barres de progression : la valeur passe par une variable CSS.
  new MutationObserver(() => {
    document.querySelectorAll("sp-progressbar").forEach((el) => el.style.setProperty("--v", `${el.getAttribute("value") || 0}%`));
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["value"] });

  // Cases cochées par le code (propriété .checked) : on reflète sur l'attribut pour le style.
  for (const tag of ["sp-checkbox", "sp-radio"]) {
    customElements.define(tag, class extends HTMLElement {
      get checked() { return this.hasAttribute("checked"); }
      set checked(v) { if (v) this.setAttribute("checked", ""); else this.removeAttribute("checked"); }
      connectedCallback() {
        this.addEventListener("click", () => {
          if (tag === "sp-radio") {
            this.parentElement.querySelectorAll("sp-radio").forEach((r) => (r.checked = r === this));
            this.parentElement.value = this.getAttribute("value");
            this.parentElement.dispatchEvent(new Event("change", { bubbles: true }));
          } else {
            this.checked = !this.checked;
            this.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
      }
    });
  }

  /* ---------- Chargeur de modules (CommonJS) ---------- */
  const builtins = { uxp, premierepro: ppro, fs: fakeFs, os: { platform: () => "win32" } };
  const cache = {};
  function normalize(path) {
    const out = [];
    for (const part of path.split("/")) {
      if (part === "..") out.pop();
      else if (part !== "." && part !== "") out.push(part);
    }
    return out.join("/");
  }
  function load(path) {
    if (cache[path]) return cache[path].exports;
    const source = getSync(`/${path}`);
    const module = { exports: {} };
    cache[path] = module;
    if (path.endsWith(".json")) {
      module.exports = JSON.parse(source);
      return module.exports;
    }
    const dir = path.slice(0, path.lastIndexOf("/"));
    const req = (name) => (name in builtins ? builtins[name] : load(normalize(`${dir}/${name}`)));
    new Function("require", "module", "exports", `${source}\n//# sourceURL=/${path}`)(req, module, module.exports);
    return module.exports;
  }

  /* ---------- Préparation du scénario ---------- */
  localStorage.clear();
  const rotation = load("plugin/src/mp4rotation.js");
  function memoryIo(path) {
    const data = files.get(path);
    return {
      size: async () => data.length,
      read: async (p, l) => data.slice(p, p + l),
      write: async (p, b) => data.set(b, p),
    };
  }
  const harness = {
    files, encodes, clips, NAMES, RUSH_DIR,
    release() { blockAt = -1; },
    setRefreshDelay(ms) { refreshDelay = ms; },
    async rotate(indexes, degrees) {
      for (const i of indexes) await rotation.setRotation(memoryIo(`${RUSH_DIR}\\${NAMES[i]}`), degrees);
    },
    // Media Encoder simulé : les n premiers proxys en file sont « terminés ».
    completeProxies(n) {
      encodes.slice(0, n).forEach((p) => files.set(p, proxyBytes.slice()));
    },
    ready: false,
  };
  window.__harness = harness;

  const settings = load("plugin/src/settings.js");
  if (params.get("compact") === "1") settings.setBool(localStorage, "compact", true);
  if (params.get("manualPreset") === "1") {
    settings.setString(localStorage, "proxyPreset", "D:\\Presets\\Proxy vertical 720x1280.epr");
    settings.setString(localStorage, "proxyPresetMode", "manual");
  }
  settings.setBool(localStorage, "checkUpdates", params.get("update") === "1");
  if (params.get("update") === "1") {
    window.fetch = async () => ({
      ok: true,
      json: async () => ({
        tag_name: "v1.0.0",
        html_url: "https://github.com/RobinRahoual/Rotate/releases/tag/v1.0.0",
        assets: [{ name: "Rotate-1.0.0-installation.zip", browser_download_url: "https://github.com/RobinRahoual/Rotate/releases/download/v1.0.0/Rotate-1.0.0-installation.zip" }],
      }),
    });
  }
  if (params.has("prerotate")) {
    harness.rotate(params.get("prerotate").split(",").map(Number), 270).then(start);
  } else {
    start();
  }

  function start() {
    load("plugin/main.js");
    // Le journal de démarrage n'apporte rien sur les captures.
    document.getElementById("log").textContent = "";
    harness.ready = true;
    void scenario;
  }
})();
