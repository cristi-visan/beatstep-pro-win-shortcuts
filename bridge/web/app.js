"use strict";

/* ===================================================================== state */
const S = {
  state: null,            // last /api/state
  cfg: null,              // working copy of config
  layout: [],
  slots: {},
  modes: {},
  profileId: "default",
  selected: null,
  learning: null,
  wizard: null,           // {slots: [...], i, group}
  knobValues: {},         // slot -> recent raw values
  recording: null,        // input element currently recording a shortcut
};

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(n.dataset, v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(kid));
  return n;
};

/* ======================================================================= api */
async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-BSB": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function loadState() {
  const st = await (await fetch("/api/state", { cache: "no-store" })).json();
  applyState(st, true);
}

function applyState(st, full) {
  S.state = st;
  S.layout = st.layout;
  S.slots = Object.fromEntries(st.layout.map(s => [s.id, s]));
  S.modes = st.encoder_modes;
  if (full || !S.cfg) {
    S.cfg = st.config;
  } else {
    S.cfg.bindings = st.config.bindings;   // server owns bindings
  }
  if (!S.cfg.profiles.some(p => p.id === S.profileId)) S.profileId = "default";
  if (!$("#device").dataset.built) buildDevice();
  renderAll();
}

let saveTimer = null;
let savePromise = Promise.resolve();
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 350);
}
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  savePromise = api("PUT", "/api/config", { profiles: S.cfg.profiles, settings: S.cfg.settings })
    .then(r => { S.cfg.bindings = r.config.bindings; })
    .catch(e => toast(`Could not save: ${e.message}`, "err"));
  return savePromise;
}

/* =================================================================== actions */
const BUTTON_TYPES = [
  ["hotkey", "Keyboard shortcut"],
  ["text", "Type text"],
  ["launch", "Launch app"],
  ["open", "Open URL, file or folder"],
  ["command", "Run command / script"],
];
const KNOB_TYPES = [
  ["volume", "System volume"],
  ["app_volume", "App volume"],
  ["scroll", "Scroll up / down"],
  ["hscroll", "Scroll left / right"],
  ["zoom", "Zoom (Ctrl + wheel)"],
  ["keys", "Shortcut per turn (left / right)"],
  ["brightness", "Screen brightness"],
];
const TYPE_NAMES = Object.fromEntries([...BUTTON_TYPES, ...KNOB_TYPES]);

const FIELDS = {
  hotkey: [{ k: "keys", label: "Shortcut", type: "keys", placeholder: "ctrl+shift+m" }],
  text: [{ k: "text", label: "Text to type", type: "textarea", placeholder: "Kind regards,\nCristi" }],
  launch: [
    { k: "target", label: "Program", placeholder: "notepad   or   C:\\Program Files\\App\\app.exe" },
    { k: "args", label: "Arguments (optional)" },
    { k: "cwd", label: "Start in folder (optional)" },
  ],
  open: [{ k: "target", label: "URL, file or folder", placeholder: "https://…   or   C:\\Users\\…\\Projects" }],
  command: [
    { k: "command", label: "Command", type: "textarea", placeholder: "powershell -ExecutionPolicy Bypass -File C:\\scripts\\deploy.ps1" },
    { k: "cwd", label: "Run in folder (optional)" },
    { k: "show_window", label: "Show a console window", type: "check" },
  ],
  volume: [],
  app_volume: [
    { k: "app", label: "App", type: "app", placeholder: "focused" },
    { k: "step", label: "Change per click (%)", type: "number", min: 1, max: 20, def: 2 },
  ],
  scroll: [{ k: "amount", label: "Lines per click", type: "number", min: 1, max: 10, def: 1 }],
  hscroll: [{ k: "amount", label: "Columns per click", type: "number", min: 1, max: 10, def: 1 }],
  zoom: [],
  keys: [
    { k: "left", label: "Turn left (counter-clockwise)", type: "keys", placeholder: "ctrl+z" },
    { k: "right", label: "Turn right (clockwise)", type: "keys", placeholder: "ctrl+y" },
  ],
  brightness: [{ k: "step", label: "Change per click (%)", type: "number", min: 1, max: 20, def: 2 }],
};

const NOTES = {
  hotkey: "Click Record and press the keys. Win-key combos can't be recorded in a browser: type them, e.g. win+shift+s.",
  launch: "App names Windows knows (notepad, code, spotify) work, or a full path to an .exe.",
  command: "Runs through cmd.exe. Output is hidden unless you show the console.",
  volume: "Same as the volume keys: 2% per click, with the Windows volume overlay.",
  app_volume: "“focused” changes whichever app is in front. The app must be playing audio.",
  zoom: "Ctrl + mouse wheel: works in browsers, Office, VS Code, Figma, Photoshop…",
  keys: "The shortcut repeats once per knob click, e.g. Ctrl+Z / Ctrl+Y to scrub through undo history.",
  brightness: "Built-in laptop screens only (not external monitors).",
};

const PRESETS = [
  ["", "Presets…"],
  ["media_play_pause", "Media: Play / pause"],
  ["media_next", "Media: Next track"],
  ["media_prev", "Media: Previous track"],
  ["volume_mute", "Mute / unmute"],
  ["win+d", "Show desktop"],
  ["win+tab", "Task view"],
  ["alt+tab", "Switch app"],
  ["win+shift+s", "Screenshot (Snipping Tool)"],
  ["win+v", "Clipboard history"],
  ["win+.", "Emoji panel"],
  ["win+l", "Lock PC"],
  ["ctrl+shift+m", "Teams: mute mic"],
  ["ctrl+c", "Copy"],
  ["ctrl+v", "Paste"],
  ["ctrl+z", "Undo"],
  ["ctrl+s", "Save"],
  ["alt+f4", "Close window"],
];

function prettyKeys(s) {
  if (!s) return "";
  const map = { ctrl: "Ctrl", shift: "Shift", alt: "Alt", win: "Win", media_play_pause: "Play/Pause",
    media_next: "Next", media_prev: "Prev", volume_mute: "Mute", volume_up: "Vol+", volume_down: "Vol−",
    pageup: "PgUp", pagedown: "PgDn", esc: "Esc", enter: "Enter", space: "Space" };
  return s.split(/\s+/).map(ch => ch.split("+").map(k => map[k] || (k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1))).join("+")).join(" ");
}
function base(p) { return (p || "").split(/[\\/]/).filter(Boolean).pop() || ""; }

function summarize(a) {
  if (!a) return "";
  if (a.label) return a.label;
  switch (a.type) {
    case "hotkey": return prettyKeys(a.keys) || "Shortcut";
    case "text": return `“${(a.text || "").split("\n")[0].slice(0, 18)}”`;
    case "launch":
      if ((a.args || "").startsWith("shell:AppsFolder\\")) return a.args.split("\\").pop().split("!")[0].split(/[._]/).filter(Boolean).slice(-1)[0] || "App";
      return base(a.target).replace(/\.(exe|lnk)$/i, "") || "Launch";
    case "open": {
      try { return new URL(a.target).hostname.replace(/^www\./, ""); } catch { return base(a.target) || "Open"; }
    }
    case "command": return "› " + (a.command || "").slice(0, 16);
    case "volume": return "Volume";
    case "app_volume": return (a.app && a.app !== "focused") ? `${a.app.replace(/\.exe$/i, "")} vol` : "App volume";
    case "scroll": return "Scroll";
    case "hscroll": return "H-scroll";
    case "zoom": return "Zoom";
    case "keys": return `${prettyKeys(a.left) || "–"} / ${prettyKeys(a.right) || "–"}`;
    case "brightness": return "Brightness";
    default: return a.type;
  }
}

/* ================================================================== profiles */
const profile = () => S.cfg.profiles.find(p => p.id === S.profileId) || S.cfg.profiles[0];
const defaultProfile = () => S.cfg.profiles[0];

function effectiveAction(slotId, prof = profile()) {
  const own = prof.actions[slotId];
  if (own) return { action: own, inherited: false };
  if (prof.id !== "default" && prof.inherit) {
    const d = defaultProfile().actions[slotId];
    if (d) return { action: d, inherited: true };
  }
  return { action: null, inherited: false };
}

function liveProfileId() {
  const app = (S.state?.status?.foreground || "").toLowerCase();
  const p = S.cfg.profiles.slice(1).find(p => app && p.apps.includes(app));
  return p ? p.id : "default";
}

/* ==================================================================== device */
function buildDevice() {
  const groups = { knobs: $("#knobs"), steps: $("#steps"), pads: $("#pads"), transport: $("#transport") };
  for (const s of S.layout) {
    const cls = { knob: "knob", step: "step", pad: "pad", button: "tbtn" }[s.type];
    let inner;
    if (s.type === "knob") inner = [el("span", { class: "dial" }), el("span", { class: "cap" })];
    else if (s.type === "step") inner = [el("span", { class: "led" }), el("span", { class: "cap" })];
    else if (s.type === "pad") inner = [el("span", { class: "num", text: s.id.slice(1) }), el("span", { class: "face" }), el("span", { class: "cap" })];
    else inner = [el("span", { class: "face", text: s.label }), el("span", { class: "cap" })];
    const b = el("button", { class: `ctl ${cls}`, type: "button", dataset: { slot: s.id }, onclick: () => select(s.id) }, inner);
    groups[s.group].append(b);
  }
  $("#device").dataset.built = "1";
}

function ctlEl(slotId) { return document.querySelector(`.ctl[data-slot="${slotId}"]`); }

function renderControls() {
  for (const s of S.layout) {
    const n = ctlEl(s.id);
    if (!n) continue;
    const bound = !!S.cfg.bindings[s.id];
    const { action, inherited } = effectiveAction(s.id);
    const text = summarize(action);
    n.classList.toggle("unbound", !bound);
    n.classList.toggle("has-action", !!action && !inherited);
    n.classList.toggle("inherited", !!action && inherited);
    n.classList.toggle("selected", S.selected === s.id);
    n.classList.toggle("learning", S.learning === s.id);
    if (s.type === "pad") {
      n.querySelector(".face").textContent = text;
    } else if (s.type === "button") {
      n.querySelector(".cap").textContent = text;
    } else {
      n.querySelector(".cap").textContent = text || (s.type === "knob" ? s.id.slice(1) : s.id.slice(1));
    }
    const state = !bound ? "not learned yet" : action ? `${text}${inherited ? " (from Default)" : ""}` : "no action";
    n.setAttribute("aria-label", `${s.label}: ${state}`);
    n.title = `${s.label} — ${state}`;
  }
}

function flash(slotId, cls = "flash", ms = 160) {
  const n = ctlEl(slotId);
  if (!n) return;
  n.classList.add(cls);
  clearTimeout(n[`_${cls}`]);
  n[`_${cls}`] = setTimeout(() => n.classList.remove(cls), ms);
}

function turnKnob(slotId, value) {
  const n = ctlEl(slotId);
  if (!n || !n.classList.contains("knob")) return;
  const dial = n.querySelector(".dial");
  const b = S.cfg.bindings[slotId];
  let angle = n._angle || 0;
  if (b && b.encoder_mode === "absolute") angle = (value / 127) * 270 - 135;
  else angle += (n._lastVal !== undefined && value < n._lastVal ? -1 : 1) * 12 * (b && b.invert ? -1 : 1);
  if (b && b.encoder_mode === "relative_64") angle = (n._angle || 0) + (value - 64) * 12;
  if (b && b.encoder_mode === "relative_2c") angle = (n._angle || 0) + (value < 64 ? value : value - 128) * 12;
  if (b && b.encoder_mode === "relative_sb") angle = (n._angle || 0) + ((value & 64) ? -(value & 63) : (value & 63)) * 12;
  n._angle = angle; n._lastVal = value;
  dial.style.transform = `rotate(${angle}deg)`;
}

/* ==================================================================== header */
function renderStatus() {
  const st = S.state.status;
  const dev = $("#deviceChip");
  const preview = S.state.platform !== "win32";
  if (st.ports.length) {
    dev.className = "chip ok";
    dev.textContent = "BeatStep Pro connected";
    dev.title = st.ports.join("\n");
  } else {
    dev.className = "chip err";
    dev.textContent = preview ? "Preview mode (no MIDI)" : "BeatStep Pro not found";
    dev.title = st.midi_error || "Plug it in via USB. The app checks every 2 seconds.";
  }
  const app = st.foreground || "–";
  const live = S.cfg.profiles.find(p => p.id === liveProfileId());
  $("#appChip").textContent = `Focused: ${app}${live && live.id !== "default" ? ` → ${live.name}` : ""}`;
  const pb = $("#pauseBtn");
  pb.textContent = st.paused ? "Resume" : "Pause";
  pb.classList.toggle("active", st.paused);
  dev.classList.toggle("paused", st.paused);
  if (st.paused) { dev.textContent += " · paused"; }
  renderTabs();
}

function renderTabs() {
  const tabs = $("#profileTabs");
  tabs.replaceChildren();
  const liveId = liveProfileId();
  for (const p of S.cfg.profiles) {
    tabs.append(el("button", {
      class: "tab", role: "tab", type: "button", "aria-selected": String(p.id === S.profileId),
      title: p.id === "default" ? "Used when no app profile matches" : `Active when focused: ${p.apps.join(", ") || "(no apps yet)"}`,
      onclick: () => { S.profileId = p.id; renderAll(); },
    }, p.name, p.id === liveId ? el("span", { class: "live", title: "Active right now" }) : null));
  }
  const info = $("#profileInfo");
  info.replaceChildren();
  const p = profile();
  if (p.id === "default") {
    info.append("Used whenever no app profile matches the focused app.");
  } else {
    info.append(`Active in ${p.apps.join(", ") || "— no apps set"}${p.inherit ? " · unassigned controls use Default" : ""}`,
      el("button", { class: "btn ghost small", type: "button", onclick: () => openProfileDialog(p) }, "Edit"));
  }
}

/* ================================================================= inspector */
function select(slotId) {
  S.selected = slotId;
  renderControls();
  renderInspector();
}

function renderInspector() {
  const box = $("#inspector");
  box.replaceChildren();
  const slotId = S.selected;
  if (!slotId) {
    const anyBound = Object.keys(S.cfg.bindings).length > 0;
    box.append(el("div", { class: "empty-state" },
      el("h2", { class: "title", text: anyBound ? "Pick a control" : "Getting started" }),
      anyBound
        ? el("p", { text: "Click a pad, knob or button on the drawing, or just press it on the BeatStep while this page is open." })
        : el("ol", {},
          el("li", {}, "On the BeatStep Pro, press ", el("b", { text: "CNTRL" }), " so the pads and knobs act as a controller."),
          el("li", {}, "Click ", el("b", { text: "Learn all pads" }), " and tap the pads in order, 1 → 16."),
          el("li", {}, "Do the same for knobs (turn each one) and anything else you want to use."),
          el("li", {}, "Click a control here and choose what it should do.")),
      el("p", { class: "hint", text: "Tip: in Arturia MIDI Control Center, set the knobs to “Relative #1”. Absolute knobs stop at their end." })));
    return;
  }

  const s = S.slots[slotId];
  const b = S.cfg.bindings[slotId];
  const prof = profile();

  // ---- header / binding
  box.append(el("h2", { class: "title", text: s.label }));
  box.append(el("div", { class: "midi-id", text: b ? describeIdentity(b.midi) : "Not learned yet" }));
  const learnBtn = el("button", {
    class: "btn small" + (S.learning === slotId ? " active" : ""), type: "button",
    onclick: () => S.learning === slotId ? cancelLearn() : startLearn(slotId),
  }, S.learning === slotId ? "Cancel learning" : (b ? "Re-learn" : "Learn"));
  const row = el("div", { class: "row", style: "margin-top:10px" }, learnBtn);
  if (b) row.append(el("button", { class: "btn small ghost", type: "button", onclick: () => unbind(slotId) }, "Forget"));
  box.append(row);
  if (S.learning === slotId) {
    box.append(el("p", { class: "hint", text: s.type === "knob" ? "Turn the knob on the BeatStep, both directions." : "Press it on the BeatStep now." }));
  }

  // ---- knob settings
  if (s.type === "knob" && b) {
    const sec = el("div", { class: "section" }, el("h3", { text: "Knob behaviour" }));
    const sel = el("select", { "aria-label": "Encoder mode", onchange: e => setBinding(slotId, { encoder_mode: e.target.value }) },
      Object.entries(S.modes).map(([k, v]) => el("option", { value: k, selected: b.encoder_mode === k }, v)));
    sec.append(el("label", { class: "field" }, el("span", { text: "Encoder mode" }), sel));
    sec.append(el("label", { class: "check" },
      el("input", { type: "checkbox", checked: b.invert, onchange: e => setBinding(slotId, { invert: e.target.checked }) }),
      "Reverse direction"));
    const sens = el("select", { onchange: e => setBinding(slotId, { sensitivity: +e.target.value }) },
      [1, 2, 3, 4, 5].map(v => el("option", { value: v, selected: (b.sensitivity || 1) === v }, `×${v}`)));
    sec.append(el("label", { class: "field" }, el("span", { text: "Speed" }), sens));
    sec.append(el("div", { class: "field" }, el("span", { text: "Last values received" }),
      el("div", { class: "values", id: "knobValues", text: (S.knobValues[slotId] || []).join("  ") || "Turn the knob…" })));
    box.append(sec);
  }

  // ---- action
  const sec = el("div", { class: "section" });
  sec.append(el("h3", { text: `Action · ${prof.name}` }));
  const { action, inherited } = effectiveAction(slotId);
  if (inherited) {
    sec.append(el("div", { class: "inherit-note" },
      `Uses Default: ${TYPE_NAMES[action.type] || action.type} — ${summarize(action)}. `,
      el("button", { class: "btn small", type: "button", onclick: () => { prof.actions[slotId] = { ...action }; changed(); } }, "Override for this app")));
  }
  const own = prof.actions[slotId];
  const types = s.type === "knob" ? KNOB_TYPES : BUTTON_TYPES;
  const typeSel = el("select", {
    "aria-label": "Action type",
    onchange: e => {
      const t = e.target.value;
      if (!t) delete prof.actions[slotId];
      else prof.actions[slotId] = defaultsFor(t, own);
      changed(); renderInspector();
    },
  }, el("option", { value: "" }, inherited ? "— (use Default)" : "— Nothing —"),
    s.type === "knob"
      ? [el("optgroup", { label: "Knob actions" }, types.map(([v, n]) => el("option", { value: v, selected: own?.type === v }, n))),
        el("optgroup", { label: "Fire on clockwise turn" }, BUTTON_TYPES.map(([v, n]) => el("option", { value: v, selected: own?.type === v }, n)))]
      : types.map(([v, n]) => el("option", { value: v, selected: own?.type === v }, n)));
  sec.append(el("label", { class: "field" }, el("span", { text: "When pressed" + (s.type === "knob" ? " / turned" : "") }), typeSel));

  if (own) {
    if (own.type === "hotkey") {
      const presetSel = el("select", {
        "aria-label": "Shortcut presets",
        onchange: e => { if (e.target.value) { own.keys = e.target.value; own.label = own.label || ""; changed(); renderInspector(); } },
      }, PRESETS.map(([v, n]) => el("option", { value: v }, n)));
      sec.append(el("label", { class: "field" }, el("span", { text: "Common shortcuts" }), presetSel));
    }
    if (own.type === "launch") sec.append(appPicker(own));
    for (const f of FIELDS[own.type] || []) sec.append(fieldFor(own, f));
    sec.append(fieldFor(own, { k: "label", label: s.type === "pad" ? "Name on the pad (optional)" : "Name (optional)", placeholder: summarize({ ...own, label: "" }) }));
    if (NOTES[own.type]) sec.append(el("p", { class: "hint", text: NOTES[own.type] }));

    const testBtn = el("button", { class: "btn small", type: "button", onclick: () => testAction(own, s.type === "knob", testBtn) }, "Test in 3 s");
    sec.append(el("div", { class: "row", style: "margin-top:8px" }, testBtn, el("span", { class: "spacer" }),
      el("button", { class: "btn small ghost danger", type: "button", onclick: () => { delete prof.actions[slotId]; changed(); renderInspector(); } }, "Remove action")));
  }
  box.append(sec);
}

/* ----------------------------------------------------- Start menu picker */
S.startApps = null;
function loadStartApps(refresh) {
  if (!refresh && S.startApps) return Promise.resolve(S.startApps);
  return fetch("/api/start-apps" + (refresh ? "?refresh=1" : ""), { cache: "no-store" })
    .then(r => r.json()).then(d => (S.startApps = d.apps || []));
}

function appPicker(action) {
  const search = el("input", { type: "search", placeholder: "Search apps… (e.g. spotify)", "aria-label": "Search Start menu apps", autocomplete: "off" });
  const list = el("ul", { class: "app-list", role: "listbox", "aria-label": "Start menu apps" });
  const status = el("span", { class: "hint", text: "Loading apps from the Start menu…" });
  const choose = a => {
    const prevName = action._picked;
    action.target = a.target;
    action.args = a.args || "";
    delete action.cwd;
    if (!action.label || action.label === prevName) action.label = a.name;
    action._picked = a.name;
    changed();
    renderInspector();
    toast(`${a.name} selected`, "ok");
  };
  const render = () => {
    const apps = S.startApps || [];
    const q = search.value.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    const hits = apps.filter(a => words.every(w => a.name.toLowerCase().includes(w)));
    hits.sort((a, b) => (b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q)));
    list.replaceChildren(...hits.slice(0, 60).map(a => el("li", {},
      el("button", { type: "button", role: "option", onclick: () => choose(a), title: `${a.target} ${a.args || ""}`.trim() },
        el("span", { class: "app-name", text: a.name }),
        a.id && a.id.includes("!") ? el("span", { class: "app-kind", text: "Store app" }) : null))));
    status.textContent = apps.length
      ? (hits.length ? `${hits.length} app${hits.length === 1 ? "" : "s"}${hits.length > 60 ? " (showing 60)" : ""}` : "No app matches. Check the spelling, or fill in Program below.")
      : "No apps found.";
  };
  search.addEventListener("input", render);
  search.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); list.querySelector("button")?.click(); }
    if (e.key === "ArrowDown") { e.preventDefault(); list.querySelector("button")?.focus(); }
  });
  list.addEventListener("keydown", e => {
    const items = [...list.querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown" && i < items.length - 1) { e.preventDefault(); items[i + 1].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); (i > 0 ? items[i - 1] : search).focus(); }
  });
  const refresh = el("button", { class: "btn ghost small", type: "button", onclick: () => {
    status.textContent = "Refreshing…";
    loadStartApps(true).then(render).catch(() => { status.textContent = "Could not list apps."; });
  } }, "Refresh");
  loadStartApps(false).then(render).catch(() => { status.textContent = "Could not list apps."; });
  if (!action.target) setTimeout(() => search.focus(), 0);
  const current = action.target
    ? el("div", { class: "picked" }, "Launches: ", el("b", { text: action.label || summarize(action) }))
    : null;
  return el("div", { class: "field picker" },
    el("div", { class: "row" }, el("span", { text: "Pick from Start menu" }), el("span", { class: "spacer" }), refresh),
    current, search, list, status,
    el("span", { class: "hint", text: "Or fill in a program path yourself below." }));
}

function defaultsFor(type, prev) {
  const a = { type };
  for (const f of FIELDS[type] || []) if (f.def !== undefined) a[f.k] = f.def;
  if (type === "app_volume") a.app = "focused";
  if (prev && prev.label) a.label = prev.label;
  return a;
}

function fieldFor(action, f) {
  const set = v => { if (v === "" || v === undefined) delete action[f.k]; else action[f.k] = v; changed(); };
  if (f.type === "check") {
    return el("label", { class: "check" },
      el("input", { type: "checkbox", checked: !!action[f.k], onchange: e => set(e.target.checked || undefined) }), f.label);
  }
  if (f.type === "textarea") {
    return el("label", { class: "field" }, el("span", { text: f.label }),
      el("textarea", { placeholder: f.placeholder || "", oninput: e => set(e.target.value) }, action[f.k] || ""));
  }
  if (f.type === "number") {
    return el("label", { class: "field" }, el("span", { text: f.label }),
      el("input", { type: "number", min: f.min, max: f.max, value: action[f.k] ?? f.def ?? "",
        oninput: e => set(e.target.value === "" ? undefined : Math.max(f.min, Math.min(f.max, +e.target.value))) }));
  }
  if (f.type === "keys") {
    const input = el("input", { type: "text", value: action[f.k] || "", placeholder: f.placeholder || "", spellcheck: "false",
      oninput: e => set(e.target.value.trim()) });
    const rec = el("button", { class: "btn small", type: "button", onclick: () => toggleRecord(input, rec, set) }, "Record");
    return el("label", { class: "field" }, el("span", { text: f.label }), el("div", { class: "keys-input" }, input, rec));
  }
  if (f.type === "app") {
    const input = el("input", { type: "text", value: action[f.k] || "", placeholder: f.placeholder, list: "audioApps",
      oninput: e => set(e.target.value.trim().toLowerCase()) });
    const chips = el("div", { class: "chips" });
    const pick = name => { input.value = name; set(name); };
    chips.append(el("button", { type: "button", onclick: () => pick("focused") }, "focused"));
    fetch("/api/audio-apps").then(r => r.json()).then(d => {
      for (const a of d.apps) chips.append(el("button", { type: "button", onclick: () => pick(a) }, a));
    }).catch(() => {});
    return el("div", { class: "field" }, el("span", { text: f.label }), input,
      el("span", { class: "hint", text: "Apps playing audio right now:" }), chips);
  }
  return el("label", { class: "field" }, el("span", { text: f.label }),
    el("input", { type: "text", value: action[f.k] || "", placeholder: f.placeholder || "", spellcheck: "false",
      oninput: e => set(e.target.value) }));
}

function changed() {
  scheduleSave();
  renderControls();
}

async function setBinding(slotId, patch) {
  Object.assign(S.cfg.bindings[slotId], patch);
  try { await api("POST", "/api/binding", { slot: slotId, ...patch }); }
  catch (e) { toast(e.message, "err"); }
}

/* ======================================================= shortcut recording */
const CODE_NAMES = {
  Enter: "enter", NumpadEnter: "enter", Escape: "esc", Space: "space", Tab: "tab", Backspace: "backspace",
  Delete: "delete", Insert: "insert", Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Minus: "-", Equal: "=",
  BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'", Comma: ",", Period: ".",
  Slash: "/", Backquote: "`", PrintScreen: "printscreen", CapsLock: "capslock", ContextMenu: "menu",
  NumpadAdd: "num+", NumpadSubtract: "num-", NumpadMultiply: "num*", NumpadDivide: "num/", NumpadDecimal: "num.",
  MediaPlayPause: "media_play_pause", MediaTrackNext: "media_next", MediaTrackPrevious: "media_prev",
  MediaStop: "media_stop", AudioVolumeMute: "volume_mute", AudioVolumeUp: "volume_up", AudioVolumeDown: "volume_down",
  Pause: "pause", ScrollLock: "scrolllock", NumLock: "numlock",
};
function codeName(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return "num" + code.slice(6);
  if (/^F\d{1,2}$/.test(code)) return code.toLowerCase();
  return CODE_NAMES[code] || null;
}

function toggleRecord(input, btn, set) {
  if (S.recording) stopRecord();
  if (S.recording && S.recording.input === input) return;
  S.recording = { input, btn, set };
  input.classList.add("recording");
  btn.textContent = "Press keys…";
  input.focus();
}
function stopRecord() {
  if (!S.recording) return;
  S.recording.input.classList.remove("recording");
  S.recording.btn.textContent = "Record";
  S.recording = null;
}
window.addEventListener("keydown", e => {
  if (!S.recording) return;
  if (["Control", "Shift", "Alt", "Meta", "OS"].includes(e.key)) { e.preventDefault(); return; }
  e.preventDefault();
  e.stopPropagation();
  const name = codeName(e.code);
  if (!name) { toast(`That key (${e.code}) can't be recorded — type its name instead.`, "err"); return; }
  if (name === "esc" && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) { stopRecord(); return; }
  const parts = [];
  if (e.ctrlKey) parts.push("ctrl");
  if (e.shiftKey) parts.push("shift");
  if (e.altKey) parts.push("alt");
  if (e.metaKey) parts.push("win");
  parts.push(name);
  const combo = parts.join("+");
  S.recording.input.value = combo;
  S.recording.set(combo);
  stopRecord();
}, true);

/* ================================================================== testing */
function testAction(action, isKnob, btn) {
  let n = 3;
  btn.disabled = true;
  const tick = () => {
    if (n === 0) {
      btn.textContent = "Test in 3 s";
      btn.disabled = false;
      api("POST", "/api/test", { action, delta: isKnob ? 1 : null }).catch(e => toast(e.message, "err"));
      return;
    }
    btn.textContent = `Switch window… ${n}`;
    n -= 1;
    setTimeout(tick, 1000);
  };
  tick();
}

/* =================================================================== learn */
const GROUP_NAMES = { pads: "pads", knobs: "knobs", steps: "step buttons", transport: "transport buttons" };

async function startLearn(slotId) {
  if (saveTimer) await saveNow(); else await savePromise;
  try { await api("POST", "/api/learn", { slot: slotId }); }
  catch (e) { toast(e.message, "err"); }
}
async function cancelLearn() {
  S.wizard = null;
  try { await api("POST", "/api/learn/cancel", {}); } catch { /* ignore */ }
  hideBanner();
}
async function unbind(slotId) {
  try { await api("POST", "/api/unbind", { slot: slotId }); await refreshBindings(); }
  catch (e) { toast(e.message, "err"); }
}
async function refreshBindings() {
  const st = await (await fetch("/api/state", { cache: "no-store" })).json();
  applyState(st, false);
}

function startWizard(group) {
  const slots = S.layout.filter(s => s.group === group).map(s => s.id);
  S.wizard = { slots, i: 0, group };
  wizardStep();
}
function wizardStep() {
  const w = S.wizard;
  if (!w) return;
  if (w.i >= w.slots.length) {
    S.wizard = null;
    hideBanner();
    toast(`All ${GROUP_NAMES[w.group]} learned.`, "ok");
    return;
  }
  const id = w.slots[w.i];
  select(id);
  startLearn(id);
}
function showLearnBanner(slotId, msg) {
  const s = S.slots[slotId];
  const w = S.wizard;
  const banner = $("#banner");
  banner.className = "banner";
  banner.replaceChildren(
    el("div", { class: "grow" },
      el("b", { text: msg || (s.type === "knob" ? `Turn ${s.label} on the BeatStep` : `Press ${s.label} on the BeatStep`) }),
      w ? el("span", { class: "hint", text: `  ·  ${w.i + 1} of ${w.slots.length}` }) : null),
    w ? el("button", { class: "btn small", type: "button", onclick: () => { w.i += 1; wizardStep(); } }, "Skip") : null,
    el("button", { class: "btn small ghost", type: "button", onclick: cancelLearn }, w ? "Stop" : "Cancel"));
  banner.hidden = false;
}
function hideBanner() {
  const banner = $("#banner");
  banner.hidden = true;
  renderOnboarding();
}
function renderOnboarding() {
  const banner = $("#banner");
  if (!banner.hidden && !banner.classList.contains("info")) return;
  if (Object.keys(S.cfg.bindings).length === 0 && !S.learning) {
    banner.className = "banner info";
    banner.replaceChildren(el("div", { class: "grow" },
      "Start here: press ", el("b", { text: "CNTRL" }), " on the BeatStep Pro, then click ",
      el("b", { text: "Learn all pads" }), " and tap the pads from 1 to 16."),
      el("button", { class: "btn small primary", type: "button", onclick: () => startWizard("pads") }, "Learn all pads"));
    banner.hidden = false;
  } else if (banner.classList.contains("info")) {
    banner.hidden = true;
  }
}

/* ================================================================== events */
function connectEvents() {
  const es = new EventSource("/api/events");
  es.onopen = () => { loadState().catch(() => {}); };
  es.onmessage = e => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    onEvent(ev);
  };
  es.onerror = () => {
    const dev = $("#deviceChip");
    dev.className = "chip err";
    dev.textContent = "App not running?";
    dev.title = "The editor lost its connection to BeatStep Bridge. Start the app again; this page reconnects by itself.";
  };
}

function onEvent(ev) {
  const st = S.state && S.state.status;
  switch (ev.kind) {
    case "midi": {
      addLog(ev);
      if (ev.slot) {
        flash(ev.slot);
        if (S.slots[ev.slot]?.type === "knob" && ev.identity.startsWith("cc:")) {
          const vals = (S.knobValues[ev.slot] = [...(S.knobValues[ev.slot] || []), ev.value].slice(-14));
          turnKnob(ev.slot, ev.value);
          if (S.selected === ev.slot) { const v = $("#knobValues"); if (v) v.textContent = vals.join("  "); }
        }
        if (!ev.learning && S.selected === null) { /* first press focuses that control */ select(ev.slot); }
      }
      break;
    }
    case "learn": onLearn(ev); break;
    case "fired": if (ev.slot) flash(ev.slot, "fired", 400); break;
    case "error":
      if (ev.slot) flash(ev.slot, "errored", 1200);
      toast(`${ev.slot ? S.slots[ev.slot]?.label + ": " : ""}${ev.message}`, "err");
      break;
    case "ports": if (st) { st.ports = ev.ports; renderStatus(); } break;
    case "paused": if (st) { st.paused = ev.paused; renderStatus(); } break;
    case "foreground":
      if (st) {
        st.foreground = ev.app;
        if (ev.app && !["", "python.exe", "pythonw.exe", "beatstepbridge.exe"].includes(ev.app)) {
          const r = S.state.recent_apps;
          const i = r.indexOf(ev.app); if (i >= 0) r.splice(i, 1);
          r.unshift(ev.app); r.length = Math.min(r.length, 15);
        }
        renderStatus();
      }
      break;
    case "autostart": if (st) st.autostart = ev.enabled; break;
    case "synth": if (st) { st.synth_active = ev.active; renderSynthBanner(); } break;
  }
}

function onLearn(ev) {
  const s = S.slots[ev.slot];
  switch (ev.state) {
    case "waiting":
      S.learning = ev.slot;
      showLearnBanner(ev.slot);
      break;
    case "keep_turning":
      showLearnBanner(ev.slot, `Got ${ev.label}. Keep turning ${s.label} both ways for a second…`);
      break;
    case "done":
      S.learning = null;
      refreshBindings().then(() => {
        if (S.wizard) { S.wizard.i += 1; wizardStep(); }
        else { hideBanner(); toast(`${s.label} → ${ev.label}${s.type === "knob" ? ` · ${S.modes[ev.encoder_mode]}` : ""}`, "ok"); }
      });
      break;
    case "timeout":
      S.learning = null;
      if (S.wizard) {
        showLearnBanner(ev.slot, `Nothing received for ${s.label}. Is the BeatStep in CNTRL mode?`);
        const banner = $("#banner");
        banner.insertBefore(el("button", { class: "btn small primary", type: "button", onclick: () => wizardStep() }, "Retry"), banner.children[1]);
      } else {
        hideBanner();
        toast(`Nothing received for ${s.label}. Is the BeatStep in CNTRL mode?`, "err");
      }
      break;
    case "cancelled":
      S.learning = null;
      if (!S.wizard) hideBanner();
      break;
  }
  renderControls();
  if (S.selected === ev.slot) renderInspector();
}

/* ===================================================================== log */
const logRows = [];
function addLog(ev) {
  const ol = $("#log");
  const empty = ol.querySelector(".empty");
  if (empty) empty.remove();
  const t = new Date().toLocaleTimeString([], { hour12: false });
  const slotLabel = ev.slot ? S.slots[ev.slot]?.label : "not learned";
  const li = el("li", {},
    el("span", { class: "t", text: t }),
    el("span", { text: ev.label }),
    el("span", { text: `val ${ev.value}` }),
    el("span", { class: "slot" + (ev.slot ? "" : " none"), text: slotLabel }));
  if (!ev.slot && S.selected) {
    const sel = S.selected;
    li.lastChild.append(" ", el("button", { class: "btn small", type: "button", onclick: async () => {
      try { await api("POST", "/api/bind", { slot: sel, midi: ev.identity }); await refreshBindings(); toast(`${S.slots[sel].label} → ${ev.label}`, "ok"); }
      catch (e) { toast(e.message, "err"); }
    } }, `Use for ${S.slots[sel].label}`));
  }
  ol.prepend(li);
  logRows.unshift(li);
  while (logRows.length > 60) logRows.pop().remove();
}
function renderEmptyLog() {
  const ol = $("#log");
  if (!ol.children.length) ol.append(el("li", { class: "empty" }, "Press a pad or turn a knob on the BeatStep: messages show up here."));
}

/* ================================================================= dialogs */
function openProfileDialog(existing) {
  const dlg = $("#profileDialog");
  const form = $("#profileForm");
  $("#profileDialogTitle").textContent = existing ? `Edit “${existing.name}”` : "New app profile";
  form.name.value = existing ? existing.name : "";
  form.apps.value = existing ? existing.apps.join(", ") : "";
  form.inherit.checked = existing ? existing.inherit : true;
  $("#deleteProfileBtn").hidden = !existing;
  const chips = $("#recentApps");
  chips.replaceChildren();
  const recents = (S.state.recent_apps || []).filter(a => !/^(chrome|msedge|firefox|brave|opera)\.exe$/.test(a) || true);
  if (!recents.length) chips.append(el("span", { class: "none", text: "Click on another app window, then come back here." }));
  for (const a of recents) {
    chips.append(el("button", { type: "button", onclick: () => {
      const cur = form.apps.value.split(/[,\s]+/).filter(Boolean);
      if (!cur.includes(a)) cur.push(a);
      form.apps.value = cur.join(", ");
      if (!form.name.value) form.name.value = a.replace(/\.exe$/i, "").replace(/^./, c => c.toUpperCase());
    } }, a));
  }
  $("#deleteProfileBtn").onclick = () => {
    if (!existing) return;
    if (!confirm(`Delete the profile “${existing.name}” and its actions?`)) return;
    S.cfg.profiles = S.cfg.profiles.filter(p => p !== existing);
    S.profileId = "default";
    dlg.close("deleted");
    changed(); renderAll();
  };
  dlg.onclose = () => {
    if (dlg.returnValue !== "ok") return;
    const apps = form.apps.value.split(/[,\s]+/).map(a => a.trim().toLowerCase()).filter(Boolean)
      .map(a => a.endsWith(".exe") ? a : a + ".exe");
    if (existing) {
      existing.name = form.name.value.trim() || existing.name;
      existing.apps = apps;
      existing.inherit = form.inherit.checked;
    } else {
      const id = "p" + Date.now().toString(36);
      S.cfg.profiles.push({ id, name: form.name.value.trim() || "App", apps, inherit: form.inherit.checked, actions: {} });
      S.profileId = id;
    }
    changed(); renderAll();
  };
  dlg.returnValue = "";
  dlg.showModal();
}

function openSettings() {
  const dlg = $("#settingsDialog");
  const form = $("#settingsForm");
  const st = S.cfg.settings;
  form.autostart.checked = !!S.state.status.autostart;
  form.autostart.disabled = S.state.platform !== "win32";
  form.open_editor_on_start.checked = !!st.open_editor_on_start;
  form.device_match.value = st.device_match;
  form.port.value = st.port;
  $("#configPath").textContent = `Settings file: ${S.state.status.config_path}`;
  dlg.onclose = async () => {
    if (dlg.returnValue !== "ok") return;
    st.open_editor_on_start = form.open_editor_on_start.checked;
    st.device_match = form.device_match.value.trim() || "beatstep";
    st.port = +form.port.value || 8765;
    saveNow();
    if (S.state.platform === "win32" && form.autostart.checked !== !!S.state.status.autostart) {
      try { await api("POST", "/api/autostart", { enabled: form.autostart.checked }); S.state.status.autostart = form.autostart.checked; }
      catch (e) { toast(e.message, "err"); }
    }
  };
  dlg.returnValue = "";
  dlg.showModal();
}

/* =================================================================== toast */
function toast(msg, kind = "") {
  const t = el("div", { class: `toast ${kind}`, role: kind === "err" ? "alert" : "status", text: msg });
  $("#toasts").append(t);
  setTimeout(() => t.remove(), kind === "err" ? 6000 : 3200);
}

/* ================================================================== helpers */
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
function describeIdentity(id) {
  if (!id) return "Not learned";
  const p = id.split(":");
  if (p[0] === "note") { const n = +p[2]; return `Note ${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 2} (${n}) · ch ${p[1]}`; }
  if (p[0] === "cc") return `CC ${p[2]} · ch ${p[1]}`;
  if (p[0] === "pc") return `Program ${p[2]} · ch ${p[1]}`;
  if (p[0] === "mmc") return `MMC ${p[1].replace(/_/g, " ")}`;
  if (p[0] === "rt") return `Transport ${p[1]}`;
  return id;
}

function renderSynthBanner() {
  $("#synthBanner").hidden = !S.state?.status?.synth_active;
}

function renderAll() {
  renderSynthBanner();
  renderStatus();
  renderControls();
  renderInspector();
  renderOnboarding();
}

/* ==================================================================== init */
$("#pauseBtn").addEventListener("click", () =>
  api("POST", "/api/pause", { paused: !S.state.status.paused }).catch(e => toast(e.message, "err")));
$("#settingsBtn").addEventListener("click", openSettings);
$("#addProfileBtn").addEventListener("click", () => openProfileDialog(null));
$("#clearLog").addEventListener("click", () => { $("#log").replaceChildren(); logRows.length = 0; renderEmptyLog(); });
document.querySelectorAll("[data-wizard]").forEach(b => b.addEventListener("click", () => startWizard(b.dataset.wizard)));
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && (S.learning || S.wizard) && !S.recording) cancelLearn();
});

loadState().then(() => { renderEmptyLog(); connectEvents(); })
  .catch(() => { toast("Could not reach BeatStep Bridge. Is the app running?", "err"); connectEvents(); });
