const VALID_VIEWS = new Set(["today", "team", "routines"]);

function parseHash() {
  const raw = location.hash.replace(/^#/, "").trim();
  const [v, b] = raw.split(":");
  return { view: VALID_VIEWS.has(v) ? v : "team", botId: b || null };
}

const initialHash = parseHash();
const state = {
  view: initialHash.view,
  selectedBotId: initialHash.botId,
  selectedMissionId: null,
  needsPairing: false,
  voiceOpen: false,
  voiceMuted: false,
  voiceRecognition: null,
  detailsOpen: false,
  detailsTab: "activity",
  aboutExpanded: false,
  botSearch: "",
  settingsTab: "general",
  dissolvingCards: new Set(),
  recentlyDecided: new Map(),
  pendingAttachments: [],
  uploadingCount: 0,
  pendingRefresh: false,
  data: null,
};

const SVG_NS = "http://www.w3.org/2000/svg";

function svgIcon(shapes, size = 18, strokeWidth = 1.75) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const shape of shapes) {
    if (typeof shape === "string") {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", shape);
      svg.appendChild(p);
    } else {
      const [tag, attrs] = shape;
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      svg.appendChild(node);
    }
  }
  return svg;
}

/* Official Lucide icon primitives (ISC), matching T3 Code's icon set. */
const ICONS = {
  scout: () =>
    svgIcon(
      [
        "m21 21-4.34-4.34",
        ["circle", { cx: 11, cy: 11, r: 8 }],
      ],
      16,
    ),
  operator: () =>
    svgIcon(
      [
        ["polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" }],
        "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11",
      ],
      16,
    ),
  runner: () =>
    svgIcon(
      [
        ["rect", { width: 20, height: 14, x: 2, y: 3, rx: 2 }],
        ["line", { x1: 8, x2: 16, y1: 21, y2: 21 }],
        ["line", { x1: 12, x2: 12, y1: 17, y2: 21 }],
      ],
      16,
    ),
  default: () =>
    svgIcon(
      [
        "M12 8V4H8",
        ["rect", { width: 16, height: 12, x: 4, y: 8, rx: 2 }],
        "M2 14h2",
        "M20 14h2",
        "M15 13v2",
        "M9 13v2",
      ],
      16,
    ),
  plus: () => svgIcon(["M5 12h14", "M12 5v14"], 16),
  mic: () =>
    svgIcon(
      [
        "M12 19v3",
        "M19 10v2a7 7 0 0 1-14 0v-2",
        ["rect", { x: 9, y: 2, width: 6, height: 13, rx: 3 }],
      ],
      16,
    ),
  arrowUp: () => svgIcon(["m5 12 7-7 7 7", "M12 19V5"], 16, 2),
  lock: () =>
    svgIcon(
      [
        ["rect", { width: 18, height: 11, x: 3, y: 11, rx: 2, ry: 2 }],
        "M7 11V7a5 5 0 0 1 10 0v4",
      ],
      22,
    ),
  ext: () =>
    svgIcon(
      [
        "M15 3h6v6",
        "M10 14 21 3",
        "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
      ],
      14,
    ),
  check: () => svgIcon(["M20 6 9 17l-5-5"], 14, 2),
  close: () => svgIcon(["M18 6 6 18", "m6 6 12 12"], 14),
  search: () =>
    svgIcon(
      [
        "m21 21-4.34-4.34",
        ["circle", { cx: 11, cy: 11, r: 8 }],
      ],
      16,
    ),
  chevronRight: () => svgIcon(["m9 18 6-6-6-6"], 14),
  panelRight: () =>
    svgIcon(
      [
        ["rect", { width: 18, height: 18, x: 3, y: 3, rx: 2 }],
        "M15 3v18",
      ],
      16,
    ),
  panelLeft: () =>
    svgIcon(
      [
        ["rect", { width: 18, height: 18, x: 3, y: 3, rx: 2 }],
        "M9 3v18",
      ],
      16,
    ),
  inbox: () =>
    svgIcon(
      [
        ["polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" }],
        "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11",
      ],
      17,
    ),
  clock: () =>
    svgIcon(
      [
        ["circle", { cx: 12, cy: 12, r: 10 }],
        "M12 6v6l4 2",
      ],
      14,
    ),
  apps: () =>
    svgIcon(
      [
        ["rect", { width: 7, height: 7, x: 3, y: 3, rx: 1 }],
        ["rect", { width: 7, height: 7, x: 14, y: 3, rx: 1 }],
        ["rect", { width: 7, height: 7, x: 14, y: 14, rx: 1 }],
        ["rect", { width: 7, height: 7, x: 3, y: 14, rx: 1 }],
      ],
      16,
    ),
  waveform: () =>
    svgIcon(
      ["M2 10v3", "M6 6v11", "M10 3v18", "M14 8v7", "M18 5v13", "M22 10v3"],
      16,
    ),
  settings: () =>
    svgIcon(
      [
        "M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915",
        ["circle", { cx: 12, cy: 12, r: 3 }],
      ],
      16,
    ),
  monitor: () =>
    svgIcon(
      [
        ["rect", { width: 20, height: 14, x: 2, y: 3, rx: 2 }],
        ["line", { x1: 8, x2: 16, y1: 21, y2: 21 }],
        ["line", { x1: 12, x2: 12, y1: 17, y2: 21 }],
      ],
      15,
    ),
  brain: () =>
    svgIcon(
      [
        "M12 18V5",
        "M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4",
        "M17.707 6.294A3 3 0 1 0 12 5a3 3 0 1 0-5.707 1.294",
        "M17.996 5.125a4 4 0 0 1 2.526 5.77",
        "M18 18a4 4 0 0 0 2-7.465",
        "M19.967 17.482a4 4 0 1 1-7.967.517 4 4 0 1 1-7.967-.517",
        "M6 18a4 4 0 0 1-2-7.465",
        "M6.004 5.125a4 4 0 0 0-2.526 5.77",
      ],
      15,
      1.65,
    ),
  paperclip: () =>
    svgIcon(
      [
        "m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551",
      ],
      14,
    ),
  fileText: () =>
    svgIcon(
      [
        "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
        "M14 2v5a1 1 0 0 0 1 1h5",
        "M10 9H8",
        "M16 13H8",
        "M16 17H8",
      ],
      14,
    ),
  crosshair: () =>
    svgIcon(
      [
        ["circle", { cx: 12, cy: 12, r: 10 }],
        ["line", { x1: 22, x2: 18, y1: 12, y2: 12 }],
        ["line", { x1: 6, x2: 2, y1: 12, y2: 12 }],
        ["line", { x1: 12, x2: 12, y1: 6, y2: 2 }],
        ["line", { x1: 12, x2: 12, y1: 22, y2: 18 }],
      ],
      15,
    ),
  disc: () =>
    svgIcon(
      [
        ["circle", { cx: 12, cy: 12, r: 10 }],
        ["circle", { cx: 12, cy: 12, r: 2 }],
      ],
      15,
    ),
  sparkles: () =>
    svgIcon(
      [
        "M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z",
        "M20 2v4",
        "M22 4h-4",
        ["circle", { cx: 4, cy: 20, r: 2 }],
      ],
      14,
    ),
  terminal: () => svgIcon(["M12 19h8", "m4 17 6-6-6-6"], 14),
  keyboard: () =>
    svgIcon(
      [
        "M10 8h.01",
        "M12 12h.01",
        "M14 8h.01",
        "M16 12h.01",
        "M18 8h.01",
        "M6 8h.01",
        "M7 16h10",
        "M8 12h.01",
        ["rect", { width: 20, height: 16, x: 2, y: 4, rx: 2 }],
      ],
      14,
    ),
  bookOpen: () =>
    svgIcon(
      [
        "M12 5v16",
        "M20.001 19A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2 5 5 0 0 1 4-2z",
      ],
      14,
    ),
  play: () =>
    svgIcon(
      [
        "M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z",
      ],
      13,
    ),
};

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === "dataset" && typeof v === "object") {
      for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = dv;
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

/* Zero-HTML, DOM-only Markdown renderer for bot messages. */
function appendInlineMarkdown(parent, text) {
  const tokenRe = /(`[^`]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\n]+\*)/g;
  let last = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, match.index)));
    }
    const tok = match[0];
    if (tok.startsWith("`") && tok.endsWith("`")) {
      parent.appendChild(el("code", { text: tok.slice(1, -1) }));
    } else if (tok.startsWith("**") && tok.endsWith("**")) {
      const strong = document.createElement("strong");
      appendInlineMarkdown(strong, tok.slice(2, -2));
      parent.appendChild(strong);
    } else if (tok.startsWith("[")) {
      const sep = tok.indexOf("](");
      const label = tok.slice(1, sep);
      const rawUrl = tok.slice(sep + 2, -1);
      if (/^https?:\/\//i.test(rawUrl)) {
        parent.appendChild(
          el("a", {
            href: rawUrl,
            target: "_blank",
            rel: "noopener noreferrer",
            text: label,
          }),
        );
      } else if (/^(\/|\.\/|\.\.\/)/.test(rawUrl)) {
        parent.appendChild(
          el("code", {
            class: "md-file-ref",
            title: rawUrl,
            text: label,
          }),
        );
      } else {
        parent.appendChild(document.createTextNode(label));
      }
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      const em = document.createElement("em");
      appendInlineMarkdown(em, tok.slice(1, -1));
      parent.appendChild(em);
    } else {
      parent.appendChild(document.createTextNode(tok));
    }
    last = match.index + tok.length;
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

function renderMarkdown(rawText) {
  const frag = document.createDocumentFragment();
  const lines = String(rawText ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (/^```/.test(line.trim())) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      frag.appendChild(el("pre", {}, [el("code", { text: codeLines.join("\n") })]));
      continue;
    }

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const tag = heading[1].length <= 2 ? "h3" : "h4";
      const h = document.createElement(tag);
      appendInlineMarkdown(h, heading[2].trim());
      frag.appendChild(h);
      i += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, ""));
        ul.appendChild(li);
        i += 1;
      }
      frag.appendChild(ul);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const ol = document.createElement("ol");
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, lines[i].replace(/^\s*\d+[.)]\s+/, ""));
        ol.appendChild(li);
        i += 1;
      }
      frag.appendChild(ol);
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^```/.test(lines[i].trim()) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) p.appendChild(document.createElement("br"));
      appendInlineMarkdown(p, pLine);
    });
    frag.appendChild(p);
  }

  return frag;
}

function getCookie(name) {
  for (const part of document.cookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

let toastTimer = null;
function showToast(text) {
  const toast = document.getElementById("toast");
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 3400);
}

function relativeTime(iso) {
  const diffMin = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (Number.isNaN(diffMin)) return "";
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m`;
  return `${Math.round(diffMin / 60)}h`;
}

function botById(botId) {
  return (state.data?.bots ?? []).find((b) => b.id === botId);
}

function botEffectiveStatus(botId) {
  const list = (state.data?.missions ?? []).filter((m) => m.botId === botId);
  if (list.some((m) => m.status === "error")) return "error";
  if (list.some((m) => m.status === "waiting_approval")) return "waiting_approval";
  if (list.some((m) => m.status === "waiting_input")) return "waiting_input";
  if (list.some((m) => m.status === "working")) return "working";
  return "idle";
}

function statusPlainText(status) {
  switch (status) {
    case "working":
      return "Working";
    case "waiting_approval":
      return "Waiting for approval";
    case "waiting_input":
      return "Needs your input";
    case "error":
      return "Error";
    default:
      return "Ready";
  }
}

function botAvatar(bot, status) {
  const id = bot?.id ?? "default";
  const iconFn = ICONS[id] ?? ICONS.default;
  const showDot = status && status !== "idle";
  return el("div", { class: "avatar" }, [
    iconFn(),
    showDot ? el("span", { class: `avatar-dot avatar-dot--${status}` }) : null,
  ]);
}

function receiptForRequest(requestId) {
  return (state.data?.receipts ?? []).find((r) => r.requestId === requestId) ?? null;
}

function countNeedsYou() {
  const data = state.data;
  if (!data) return 0;
  const liveCount = (data.approvals?.length ?? 0) + (data.questions?.length ?? 0);
  const waitingMissions = data.missions.filter(
    (m) => m.status === "waiting_approval" || m.status === "waiting_input",
  ).length;
  return liveCount + waitingMissions;
}

async function apiJson(url, options = {}) {
  const method = (options.method ?? "GET").toUpperCase();
  const headers = { "Content-Type": "application/json", ...(options.headers ?? {}) };
  if (method !== "GET" && method !== "HEAD") {
    const csrf = getCookie("t3bot_csrf");
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  const res = await fetch(url, { ...options, method, headers });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error || `Request failed (${res.status})`);
  return payload;
}

const CARD_DISSOLVE_MS = 520;
const RECEIPT_HIGHLIGHT_MS = 1800;

function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function findApprovalNode(cardKey) {
  if (!cardKey) return null;
  const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(cardKey) : cardKey.replace(/["\\]/g, "\\$&");
  return document.querySelector(`[data-approval-key="${escaped}"]`);
}

function beginCardResolve(cardKey, decision) {
  if (!cardKey || prefersReducedMotion()) return;
  state.dissolvingCards.add(cardKey);
  state.recentlyDecided.set(cardKey, { decision, at: Date.now() });
}

function cancelCardResolve(cardKey) {
  if (!cardKey) return;
  state.dissolvingCards.delete(cardKey);
  state.recentlyDecided.delete(cardKey);
  if (state.pendingRefresh && state.dissolvingCards.size === 0) {
    state.pendingRefresh = false;
    void refreshState().catch(() => {});
  }
}

async function finishCardResolve(cardKey, decision) {
  if (!cardKey || prefersReducedMotion()) {
    await refreshState();
    return;
  }
  const node = findApprovalNode(cardKey);
  if (node) {
    const isApprove = decision === "approve_once";
    const layer = el("div", { class: "dissolve-layer", "aria-hidden": "true" }, [
      el("div", { class: "dissolve-sheen" }, [el("span", { class: "dissolve-sheen-bar" })]),
      el("span", { class: `dissolve-badge ${isApprove ? "dissolve-badge--approve" : "dissolve-badge--deny"}` }, [
        isApprove ? ICONS.check() : ICONS.close(),
      ]),
      el(
        "div",
        { class: "dissolve-motes" },
        Array.from({ length: 8 }, () => el("span", { class: "dissolve-mote" })),
      ),
    ]);
    node.classList.add("is-dissolving", isApprove ? "is-dissolving--approve" : "is-dissolving--deny");
    node.appendChild(layer);
    await new Promise((resolve) => setTimeout(resolve, CARD_DISSOLVE_MS));
  }
  state.dissolvingCards.delete(cardKey);
  state.pendingRefresh = false;
  await refreshState();
  setTimeout(() => {
    const rec = state.recentlyDecided.get(cardKey);
    if (rec && Date.now() - rec.at >= RECEIPT_HIGHLIGHT_MS - 50) {
      state.recentlyDecided.delete(cardKey);
    }
  }, RECEIPT_HIGHLIGHT_MS);
}

async function refreshState() {
  if (state.dissolvingCards.size > 0) {
    state.pendingRefresh = true;
    return;
  }
  try {
    const data = await apiJson("/api/state");
    if (state.dissolvingCards.size > 0) {
      state.pendingRefresh = true;
      return;
    }
    state.needsPairing = false;
    state.data = data;
    if (!state.selectedBotId && data.bots.length > 0) state.selectedBotId = data.bots[0].id;
    if (!state.selectedMissionId && data.missions.length > 0) state.selectedMissionId = data.missions[0].id;
    renderAll();
  } catch (err) {
    if (/pairing required/i.test(err.message)) {
      state.needsPairing = true;
      renderAll();
      return;
    }
    throw err;
  }
}

function setView(view, opts = {}) {
  state.view = VALID_VIEWS.has(view) ? view : "today";
  const nextHash =
    state.view === "team" && (opts.botId || state.selectedBotId)
      ? `#team:${opts.botId || state.selectedBotId}`
      : `#${state.view}`;
  if (location.hash !== nextHash) history.replaceState(null, "", nextHash);
  if (opts.botId) state.selectedBotId = opts.botId;
  if (opts.missionId) state.selectedMissionId = opts.missionId;
  renderAll();
}

window.addEventListener("hashchange", () => {
  const next = parseHash();
  if (next.view !== state.view || (next.botId && next.botId !== state.selectedBotId)) {
    state.view = next.view;
    if (next.botId) state.selectedBotId = next.botId;
    renderAll();
  }
});

/* Hold-to-confirm (600 ms) — no instant tap or keyboard bypass */
function makeHoldButton(labelText, onConfirm) {
  let frame = null;
  let start = 0;
  let done = false;
  const labelSpan = el("span", { text: labelText });
  const btn = el("button", { type: "button", class: "action-btn hold-btn" }, [labelSpan]);

  const reset = () => {
    cancelAnimationFrame(frame);
    frame = null;
    start = 0;
    if (!done) {
      btn.style.removeProperty("--hold-progress");
      labelSpan.textContent = labelText;
    }
  };

  const tick = (now) => {
    const pct = Math.min(1, (now - start) / 600);
    btn.style.setProperty("--hold-progress", String(pct));
    if (pct >= 1 && !done) {
      done = true;
      labelSpan.textContent = "Approved";
      onConfirm();
      return;
    }
    frame = requestAnimationFrame(tick);
  };

  const startHold = () => {
    if (done || frame !== null) return;
    start = performance.now();
    labelSpan.textContent = "Keep holding…";
    frame = requestAnimationFrame(tick);
  };

  btn.addEventListener("pointerdown", startHold);
  btn.addEventListener("pointerup", reset);
  btn.addEventListener("pointerleave", reset);
  btn.addEventListener("pointercancel", reset);
  btn.addEventListener("keydown", (ev) => {
    if ((ev.key === "Enter" || ev.key === " ") && !ev.repeat) {
      ev.preventDefault();
      startHold();
    }
  });
  btn.addEventListener("keyup", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") reset();
  });
  return btn;
}

function closeModal() {
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.remove("modal--wide");
  backdrop.hidden = true;
  sheet.replaceChildren();
}

function openApprovalSheet({ who, what, withWhat, scope, onApprove, onDeny, afterApprove, afterDeny, onError }) {
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.remove("modal--wide");
  const close = closeModal;

  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: what }),
    el("dl", { class: "modal-dl" }, [
      el("dt", { text: "Who" }),
      el("dd", { text: who }),
      el("dt", { text: "Action" }),
      el("dd", { text: what }),
      el("dt", { text: "Using" }),
      el("dd", { text: withWhat }),
      el("dt", { text: "Scope" }),
      el("dd", { text: scope }),
    ]),
    el("p", {
      class: "modal-note",
      text: `${who} never sees your password or raw secret.`,
    }),
    el("div", { class: "modal-actions" }, [
      makeHoldButton("Hold to approve", async () => {
        try {
          await onApprove();
          close();
          if (afterApprove) await afterApprove();
        } catch (err) {
          onError?.();
          showToast(err.message);
          close();
        }
      }),
      el("button", {
        type: "button",
        class: "action-btn action-btn--subtle",
        text: "Decline",
        onClick: async () => {
          try {
            await onDeny();
            close();
            if (afterDeny) await afterDeny();
          } catch (err) {
            onError?.();
            showToast(err.message);
            close();
          }
        },
      }),
      el("button", { type: "button", class: "text-btn", text: "Later", onClick: close }),
    ]),
  );

  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) close();
  };
}

const BOT_TEMPLATES = [
  {
    key: "blank",
    label: "Blank",
    role: "Assistant",
    description: "Focused helper for everyday tasks.",
    allowedTiers: ["read", "draft"],
  },
  {
    key: "research",
    label: "Research RO",
    role: "Researcher",
    description: "Searches public pages and returns short comparisons. Read-only.",
    allowedTiers: ["read"],
  },
  {
    key: "ops",
    label: "Ops & Drafts",
    role: "Operations",
    description: "Prepares replies and summaries; asks once before sending or committing.",
    allowedTiers: ["read", "draft", "commit"],
  },
];

function slugifyBotId(text) {
  return String(text ?? "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

function openBotModal(existing = null) {
  const isEdit = Boolean(existing);
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.add("modal--wide");

  const nameInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "e.g. Travel Desk",
    required: "true",
    value: existing?.name ?? "",
  });
  const idInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "Auto from name",
    readonly: isEdit ? "true" : false,
    value: existing?.id ?? "",
  });
  let idTouched = isEdit;
  idInput.addEventListener("input", () => {
    idTouched = true;
  });
  nameInput.addEventListener("input", () => {
    if (!idTouched && !isEdit) idInput.value = slugifyBotId(nameInput.value);
  });

  const roleInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "Optional (defaults to Assistant)",
    value: existing?.role ?? "",
  });
  const descInput = el("textarea", {
    class: "field-textarea",
    placeholder: "Optional — leave blank for a sensible default.",
  });
  descInput.value = existing?.description ?? "";

  const tiers = new Set(existing?.allowedTiers ?? ["read", "draft"]);
  const tierRead = el("input", { type: "checkbox", checked: tiers.has("read") });
  const tierDraft = el("input", { type: "checkbox", checked: tiers.has("draft") });
  const tierCommit = el("input", { type: "checkbox", checked: tiers.has("commit") });

  const presetButtons = [];
  const presetRow = !isEdit
    ? el("div", { class: "preset-row" })
    : null;
  if (presetRow) {
    for (const tpl of BOT_TEMPLATES) {
      const btn = el("button", {
        type: "button",
        class: "preset-btn",
        text: tpl.label,
        onClick: () => {
          for (const b of presetButtons) b.classList.remove("is-active");
          btn.classList.add("is-active");
          roleInput.value = tpl.role;
          descInput.value = tpl.description;
          tierRead.checked = tpl.allowedTiers.includes("read");
          tierDraft.checked = tpl.allowedTiers.includes("draft");
          tierCommit.checked = tpl.allowedTiers.includes("commit");
        },
      });
      presetButtons.push(btn);
      presetRow.appendChild(btn);
    }
  }

  const memorySection = isEdit ? el("div", { class: "field" }) : null;
  if (memorySection) {
    const memoryList = el("div", { class: "form-stack" });
    const memoryInput = el("input", {
      class: "field-input",
      type: "text",
      placeholder: "Verified fact or standing rule (owner only)…",
    });
    const renderMemoryList = () => {
      const entries = state.data?.botMemories?.[existing.id] ?? [];
      memoryList.replaceChildren();
      if (entries.length === 0) {
        memoryList.appendChild(
          el("span", { class: "rail-meta", text: "No standing memory saved yet." }),
        );
        return;
      }
      for (const entry of entries) {
        memoryList.appendChild(
          el("div", { class: "modal-actions modal-actions--split" }, [
            el("span", { text: entry.text }),
            el("button", {
              type: "button",
              class: "text-btn text-btn--danger",
              text: "Remove",
              onClick: async () => {
                try {
                  await apiJson(
                    `/api/bots/${encodeURIComponent(existing.id)}/memory/${encodeURIComponent(entry.id)}`,
                    { method: "DELETE" },
                  );
                  await refreshState();
                  renderMemoryList();
                } catch (err) {
                  showToast(err.message);
                }
              },
            }),
          ]),
        );
      }
    };
    const addMemoryBtn = el("button", {
      type: "button",
      class: "text-btn",
      text: "Add memory",
      onClick: async () => {
        const text = memoryInput.value.trim();
        if (!text) return;
        try {
          await apiJson(`/api/bots/${encodeURIComponent(existing.id)}/memory`, {
            method: "POST",
            body: JSON.stringify({ text, userConfirmed: true }),
          });
          memoryInput.value = "";
          showToast("Saved verified memory.");
          await refreshState();
          renderMemoryList();
        } catch (err) {
          showToast(err.message);
        }
      },
    });
    renderMemoryList();
    memorySection.append(
      el("span", { class: "field-label", text: "Standing memory (verified by you — carried across threads)" }),
      memoryList,
      el("div", { class: "modal-actions modal-actions--split" }, [memoryInput, addMemoryBtn]),
    );
  }

  let armedDelete = false;
  const deleteBtn = isEdit
    ? el("button", {
        type: "button",
        class: "text-btn text-btn--danger",
        text: "Delete bot",
        onClick: async () => {
          if (!armedDelete) {
            armedDelete = true;
            deleteBtn.textContent = "Confirm delete";
            return;
          }
          try {
            await apiJson(`/api/bots/${encodeURIComponent(existing.id)}`, { method: "DELETE" });
            if (state.selectedBotId === existing.id) state.selectedBotId = null;
            closeModal();
            showToast(`Deleted ${existing.name}.`);
            await refreshState();
            if (state.view === "team" && !state.selectedBotId) setView("today");
          } catch (err) {
            showToast(err.message);
          }
        },
      })
    : null;

  const form = el("form", {
    class: "form-stack",
    onSubmit: async (ev) => {
      ev.preventDefault();
      const allowedTiers = [];
      if (tierRead.checked) allowedTiers.push("read");
      if (tierDraft.checked) allowedTiers.push("draft");
      if (tierCommit.checked) allowedTiers.push("commit");
      if (allowedTiers.length === 0) {
        showToast("Enable at least one permission tier.");
        return;
      }
      const approvalRequiredTiers = [];
      if (allowedTiers.includes("draft")) approvalRequiredTiers.push("draft");
      if (allowedTiers.includes("commit")) approvalRequiredTiers.push("commit");

      const botName = nameInput.value.trim();
      const botId = idInput.value.trim() || slugifyBotId(botName) || "bot";
      const botRole = roleInput.value.trim() || "Assistant";
      const botDesc = descInput.value.trim() || `Helpful ${botRole.toLowerCase()} bot inside t3bot.`;

      const browser = existing?.browser ?? { gear: "none", allowCredentials: false };
      const vault = existing?.vault ?? { driver: "none", requireApprovalOnUse: true };

      const payload = {
        id: botId,
        name: botName,
        role: botRole,
        description: botDesc,
        allowedTiers,
        approvalRequiredTiers,
        workflows: existing?.workflows ?? [],
        browser,
        vault,
      };

      try {
        if (isEdit) {
          await apiJson(`/api/bots/${encodeURIComponent(existing.id)}`, {
            method: "PUT",
            body: JSON.stringify(payload),
          });
          showToast(`Saved ${payload.name}.`);
          closeModal();
          await refreshState();
        } else {
          const res = await apiJson("/api/bots", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          showToast(`Created ${res.bot.name}.`);
          closeModal();
          await refreshState();
          setView("team", { botId: res.bot.id, missionId: null });
        }
      } catch (err) {
        showToast(err.message);
      }
    },
  }, [
    el("div", { class: "form-grid-2" }, [
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Name" }), nameInput]),
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "ID" }), idInput]),
    ]),
    el("label", { class: "field" }, [el("span", { class: "field-label", text: "Role" }), roleInput]),
    el("label", { class: "field" }, [el("span", { class: "field-label", text: "Instructions" }), descInput]),
    el("div", { class: "field" }, [
      el("span", { class: "field-label", text: "Permissions (draft & commit always ask once)" }),
      el("div", { class: "check-row" }, [
        el("label", { class: "check-item" }, [tierRead, el("span", { text: "Read" })]),
        el("label", { class: "check-item" }, [tierDraft, el("span", { text: "Draft" })]),
        el("label", { class: "check-item" }, [tierCommit, el("span", { text: "Commit" })]),
      ]),
    ]),
    ...(memorySection ? [memorySection] : []),
    el("div", { class: "modal-actions modal-actions--split" }, [
      el("div", {}, [deleteBtn]),
      el("div", { class: "modal-actions-group" }, [
        el("button", { type: "button", class: "text-btn", text: "Cancel", onClick: closeModal }),
        el("button", { type: "submit", class: "action-btn", text: isEdit ? "Save" : "Create bot" }),
      ]),
    ]),
  ]);

  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: isEdit ? `Edit ${existing.name}` : "New bot" }),
    presetRow,
    form,
  );

  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
  nameInput.focus();
}

function openRoutineModal(defaultBotId = null, prefill = null) {
  const bots = state.data?.bots ?? [];
  if (bots.length === 0) {
    showToast("Create a bot first.");
    return;
  }
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.add("modal--wide");

  const nameInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "e.g. Status page check",
    required: "true",
    value: prefill?.name ?? "",
  });
  const botSelect = el("select", { class: "field-select", "aria-label": "Bot" });
  for (const b of bots) botSelect.appendChild(el("option", { value: b.id, text: b.name }));
  if (defaultBotId && bots.some((b) => b.id === defaultBotId)) botSelect.value = defaultBotId;

  const kindSelect = el("select", { class: "field-select", "aria-label": "Check type" }, [
    el("option", { value: "interval_only", text: "Interval only" }),
    el("option", { value: "http_status", text: "HTTP status change" }),
    el("option", { value: "http_contains", text: "HTTP text change" }),
  ]);
  const urlInput = el("input", {
    class: "field-input",
    type: "url",
    placeholder: "https://example.com/health",
  });
  const expectStatusInput = el("input", {
    class: "field-input",
    type: "number",
    value: "200",
    min: "100",
    max: "599",
  });
  const needleInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "Text to watch for",
  });

  const urlField = el("label", { class: "field" }, [el("span", { class: "field-label", text: "Public URL" }), urlInput]);
  const statusField = el("label", { class: "field" }, [
    el("span", { class: "field-label", text: "Expected status" }),
    expectStatusInput,
  ]);
  const needleField = el("label", { class: "field" }, [
    el("span", { class: "field-label", text: "Expected text" }),
    needleInput,
  ]);

  const syncKind = () => {
    const k = kindSelect.value;
    urlField.hidden = k === "interval_only";
    statusField.hidden = k !== "http_status";
    needleField.hidden = k !== "http_contains";
  };
  kindSelect.addEventListener("change", syncKind);
  syncKind();

  const intervalInput = el("input", { class: "field-input", type: "number", value: "300", min: "10" });
  const maxRunsInput = el("input", { class: "field-input", type: "number", value: "5", min: "1" });
  const cooldownInput = el("input", { class: "field-input", type: "number", value: "600", min: "0" });
  const promptInput = el("textarea", {
    class: "field-textarea",
    placeholder: "Optional — defaults to reporting what changed.",
    value: prefill?.prompt ?? "",
  });
  if (prefill?.prompt) promptInput.value = prefill.prompt;

  const form = el("form", {
    class: "form-stack",
    onSubmit: async (ev) => {
      ev.preventDefault();
      const k = kindSelect.value;
      const predicate =
        k === "http_status"
          ? { kind: "http_status", url: urlInput.value.trim(), expectStatus: Number(expectStatusInput.value) || 200 }
          : k === "http_contains"
            ? { kind: "http_contains", url: urlInput.value.trim(), needle: needleInput.value.trim() }
            : { kind: "interval_only" };

      try {
        await apiJson("/api/routines", {
          method: "POST",
          body: JSON.stringify({
            name: nameInput.value.trim(),
            botId: botSelect.value,
            prompt: promptInput.value.trim() || `Check "${nameInput.value.trim()}" and summarize what changed.`,
            intervalSec: Number(intervalInput.value) || 300,
            maxRunsPerDay: Number(maxRunsInput.value) || 5,
            cooldownSec: Number(cooldownInput.value) || 0,
            enabled: true,
            predicate,
          }),
        });
        closeModal();
        showToast("Routine created.");
        await refreshState();
      } catch (err) {
        showToast(err.message);
      }
    },
  }, [
    el("div", { class: "form-grid-2" }, [
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Name" }), nameInput]),
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Bot" }), botSelect]),
    ]),
    el("label", { class: "field" }, [el("span", { class: "field-label", text: "Trigger" }), kindSelect]),
    urlField,
    statusField,
    needleField,
    el("div", { class: "form-grid-3" }, [
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Interval (s)" }), intervalInput]),
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Max/day" }), maxRunsInput]),
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Cooldown (s)" }), cooldownInput]),
    ]),
    el("label", { class: "field" }, [el("span", { class: "field-label", text: "Prompt on trigger" }), promptInput]),
    el("div", { class: "modal-actions modal-actions--split" }, [
      el("span", { class: "rail-meta", text: "Wakes LLM only on change" }),
      el("div", { class: "modal-actions-group" }, [
        el("button", { type: "button", class: "text-btn", text: "Cancel", onClick: closeModal }),
        el("button", { type: "submit", class: "action-btn", text: "Create" }),
      ]),
    ]),
  ]);

  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: "New heartbeat routine" }),
    form,
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
  nameInput.focus();
}

function renderCard(card, mission) {
  const bot = botById(card.botId);
  const takeover = state.data?.takeovers?.[card.missionId]?.active === true;

  if (card.kind === "approval") {
    const stored = receiptForRequest(card.requestId);
    const finalDecision = card.decision ?? stored?.decision;
    if (finalDecision) {
      const isApproved = finalDecision === "approve_once";
      const justResolved = state.recentlyDecided.has(card.id);
      return el(
        "div",
        {
          class: `receipt${justResolved ? ` receipt--entered ${isApproved ? "receipt--approved" : "receipt--denied"}` : ""}`,
        },
        [
          el("span", { text: `${bot?.name ?? card.botId} · ${card.title}` }),
          el("span", { class: "receipt-status" }, [
            justResolved ? (isApproved ? ICONS.check() : ICONS.close()) : null,
            el("span", { text: isApproved ? "Approved once" : "Declined" }),
          ]),
        ],
      );
    }
    const isExpired = Boolean(card.expiresAt) && Date.parse(card.expiresAt) < Date.now();
    if (isExpired) {
      return el("div", { class: "approval-row approval-row--expired" }, [
        el("div", { class: "approval-row-copy" }, [
          el("strong", { text: card.title }),
          el("span", { text: `Expired · ${card.reason}` }),
        ]),
        el("button", {
          type: "button",
          class: "action-btn action-btn--subtle",
          text: "Re-request",
          onClick: async () => {
            try {
              await apiJson(`/api/cards/${encodeURIComponent(card.id)}/resume`, {
                method: "POST",
                body: JSON.stringify({ missionId: card.missionId }),
              });
              showToast("Fresh 10-minute approval window opened.");
              await refreshState();
            } catch (err) {
              showToast(err.message);
            }
          },
        }),
      ]);
    }
    const pendingAction = state.data?.pendingBotActions?.[card.requestId] ?? null;
    const vaultText = pendingAction
      ? pendingAction.profile
        ? `${pendingAction.action} bot "${pendingAction.targetBotId}" · tiers: ${(pendingAction.profile.allowedTiers ?? []).join(", ")} · browser: ${pendingAction.profile.browser?.gear ?? "none"} · vault: ${pendingAction.profile.vault?.driver ?? "none"} · #${String(pendingAction.contentHash ?? "").slice(0, 8)}`
        : `${pendingAction.action} bot "${pendingAction.targetBotId}" · #${String(pendingAction.contentHash ?? "").slice(0, 8)}`
      : card.vaultRef
        ? `1Password · ${card.vaultRef.vault} / ${card.vaultRef.item}`
        : "No vault secret";
    const sheetTitle = pendingAction
      ? `${pendingAction.action.toUpperCase()} bot "${pendingAction.targetBotId}"`
      : card.title;
    // Hold-to-Confirm must show exactly the content the server will hash-check.
    const draftPreviewText = typeof card.draftPreview === "string" ? card.draftPreview.trim() : "";
    const hashShort = typeof card.contentHash === "string" ? card.contentHash.slice(0, 12) : "";
    const bindingText = [
      draftPreviewText
        ? `Draft: "${draftPreviewText.length > 200 ? `${draftPreviewText.slice(0, 200)}…` : draftPreviewText}"`
        : "",
      hashShort ? `contentHash ${hashShort}…` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const withWhat = bindingText ? `${vaultText} · ${bindingText}` : vaultText;
    return el("div", { class: "approval-row", "data-approval-key": card.id }, [
      el("div", { class: "approval-row-copy" }, [
        el("strong", { text: card.title }),
        el("span", { text: card.reason }),
      ]),
      el("button", {
        type: "button",
        class: "action-btn",
        text: "Review",
        onClick: () =>
          openApprovalSheet({
            who: bot?.name ?? card.botId,
            what: sheetTitle,
            withWhat,
            scope: "Once · expires in 10 min",
            onApprove: async () => {
              beginCardResolve(card.id, "approve_once");
              await apiJson(`/api/cards/${encodeURIComponent(card.id)}/decide`, {
                method: "POST",
                body: JSON.stringify({
                  missionId: card.missionId,
                  decision: "approve_once",
                  userApproved: true,
                  ...(card.contentHash ? { contentHash: card.contentHash } : {}),
                }),
              });
              showToast("Approved once.");
            },
            afterApprove: () => finishCardResolve(card.id, "approve_once"),
            onDeny: async () => {
              beginCardResolve(card.id, "deny");
              await apiJson(`/api/cards/${encodeURIComponent(card.id)}/decide`, {
                method: "POST",
                body: JSON.stringify({
                  missionId: card.missionId,
                  decision: "deny",
                  userApproved: true,
                }),
              });
              showToast("Declined safely.");
            },
            afterDeny: () => finishCardResolve(card.id, "deny"),
            onError: () => cancelCardResolve(card.id),
          }),
      }),
    ]);
  }

  /* Standalone offers — directly on canvas, zero outer box */
  if (card.kind === "choice") {
    const grid = el("div", { class: "offer-grid" });
    for (const opt of card.options ?? []) {
      const rate = (opt.meta ?? []).find((m) => /rate|price/i.test(m.label))?.value ?? "";
      const [num, unit] = rate.includes("/") ? rate.split("/") : [rate, ""];
      const extras = (opt.meta ?? []).filter((m) => !/rate|price/i.test(m.label)).map((m) => m.value).join(" · ");
      grid.appendChild(
        el("div", { class: `offer ${opt.recommended ? "is-top" : ""}` }, [
          el("div", {}, [
            opt.recommended ? el("div", { class: "offer-note", text: "Recommended" }) : null,
            el("div", { class: "offer-name", text: opt.title }),
            opt.subtitle ? el("div", { class: "offer-meta", text: opt.subtitle }) : null,
          ]),
          num
            ? el("div", { class: "offer-price" }, [
                el("strong", { text: num }),
                unit ? el("span", { text: `/${unit}` }) : null,
              ])
            : null,
          extras ? el("div", { class: "offer-facts", text: extras }) : null,
          el("button", {
            type: "button",
            class: opt.recommended ? "action-btn" : "action-btn action-btn--subtle",
            text: "Select",
            onClick: () => showToast(`Selected ${opt.title} (sample option).`),
          }),
        ]),
      );
    }
    return el("section", { class: "section-block" }, [
      el("div", { class: "section-block-head" }, [
        el("h3", { class: "section-block-title", text: card.title }),
        el("span", { class: "section-block-time", text: relativeTime(card.createdAt) }),
      ]),
      grid,
    ]);
  }

  /* Quiet footnote instead of a boxed info card */
  if (card.kind === "info") {
    const meta = el("div", { class: "footnote-meta" });
    for (const f of card.facts ?? []) {
      meta.appendChild(el("span", {}, [`${f.label}: `, el("strong", { text: f.value })]));
    }
    return el("div", { class: "footnote" }, [
      el("span", { text: card.summary }),
      (card.facts ?? []).length > 0 ? meta : null,
    ]);
  }

  if (card.kind === "draft") {
    const body = el("textarea", { class: "mail-body", "aria-label": "Draft body" });
    body.value = card.body;
    return el("article", { class: "mail-sheet" }, [
      el("div", { class: "mail-row" }, [el("span", { text: "To" }), el("strong", { text: card.recipient ?? "—" })]),
      el("div", { class: "mail-row" }, [el("span", { text: "Subject" }), el("strong", { text: card.subject ?? "—" })]),
      body,
      el("div", { class: "mail-foot" }, [
        el("span", { text: "Paused until you approve" }),
        el("button", {
          type: "button",
          class: "action-btn",
          text: "Approve & send",
          onClick: async () => {
            try {
              await apiJson(
                `/api/missions/${encodeURIComponent(card.missionId)}/drafts/${encodeURIComponent(card.id)}/queue`,
                { method: "POST", body: JSON.stringify({ body: body.value }) },
              );
              showToast("Queued for single-use approval.");
              await refreshState();
            } catch (err) {
              showToast(err.message);
            }
          },
        }),
      ]),
    ]);
  }

  if (card.kind === "progress") {
    const stepper = el("div", { class: "stepper" });
    for (const s of card.steps ?? []) {
      stepper.appendChild(
        el("span", { class: `step-chip is-${s.status}` }, [
          el("span", { class: "step-mark" }),
          el("span", { text: s.label }),
        ]),
      );
    }
    return stepper;
  }

  if (card.kind === "live_screen") {
    return el("div", { class: `browser-frame ${takeover ? "is-takeover" : ""}` }, [
      el("div", { class: "browser-chrome" }, [
        el("div", { class: "traffic" }, [el("i"), el("i"), el("i")]),
        el("div", { class: "browser-url", text: card.title }),
      ]),
      el("div", { class: "browser-body" }, [
        el("div", { class: "browser-lock" }, [ICONS.lock()]),
        el("strong", { text: takeover ? "You are controlling this browser" : "Two-factor verification required" }),
        el("p", { text: card.reason || "Complete sign-in inside the isolated container, then hand control back." }),
      ]),
      el("div", { class: "browser-bar" }, [
        el("span", {
          text: takeover ? `${bot?.name ?? "Bot"} paused` : "Isolated container · no secrets in chat",
        }),
        takeover
          ? el("button", {
              type: "button",
              class: "action-btn",
              text: `Return to ${bot?.name ?? "bot"}`,
              onClick: async () => {
                await apiJson(`/api/missions/${encodeURIComponent(card.missionId)}/takeover`, {
                  method: "POST",
                  body: JSON.stringify({ active: false, loginDone: true }),
                });
                showToast(`Control returned to ${bot?.name ?? "bot"}.`);
                await refreshState();
              },
            })
          : el("button", {
              type: "button",
              class: "action-btn action-btn--amber",
              text: "Take over",
              onClick: async () => {
                await apiJson(`/api/missions/${encodeURIComponent(card.missionId)}/takeover`, {
                  method: "POST",
                  body: JSON.stringify({ active: true }),
                });
                showToast("You are in control — bot paused.");
                await refreshState();
              },
            }),
      ]),
    ]);
  }

  return el("a", {
    class: "inline-link",
    href: mission?.t3ThreadId ? state.data.t3UiUrl : card.url,
    target: "_blank",
    rel: "noopener noreferrer",
  }, [
    el("span", { text: card.label }),
    ICONS.ext(),
  ]);
}

function closeContextMenu() {
  const menu = document.getElementById("context-menu");
  if (!menu) return;
  menu.hidden = true;
  menu.replaceChildren();
}

function openBotContextMenu(ev, bot, lastMission) {
  ev.preventDefault();
  const menu = document.getElementById("context-menu");
  if (!menu) return;
  menu.replaceChildren(
    el("button", {
      type: "button",
      class: "context-menu-item",
      role: "menuitem",
      text: "Open details",
      onClick: () => {
        closeContextMenu();
        state.detailsOpen = true;
        setView("team", { botId: bot.id, missionId: lastMission?.id ?? null });
      },
    }),
    el("button", {
      type: "button",
      class: "context-menu-item",
      role: "menuitem",
      text: "Edit bot…",
      onClick: () => {
        closeContextMenu();
        openBotModal(bot);
      },
    }),
    el("button", {
      type: "button",
      class: "context-menu-item context-menu-item--danger",
      role: "menuitem",
      text: "Delete bot",
      onClick: async () => {
        closeContextMenu();
        if (!window.confirm(`Delete "${bot.name}" and its routines?`)) return;
        try {
          await apiJson(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "DELETE" });
          if (state.selectedBotId === bot.id) {
            state.selectedBotId = null;
            state.selectedMissionId = null;
          }
          showToast(`Deleted ${bot.name}.`);
          await refreshState();
        } catch (err) {
          showToast(err.message);
        }
      },
    }),
  );
  menu.hidden = false;
  const maxX = Math.max(8, window.innerWidth - 190);
  const maxY = Math.max(8, window.innerHeight - 140);
  menu.style.left = `${Math.min(ev.clientX, maxX)}px`;
  menu.style.top = `${Math.min(ev.clientY, maxY)}px`;
}

function openSettingsModal(initialTab = null) {
  const data = state.data;
  if (!data) return;
  if (initialTab) state.settingsTab = initialTab;
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.add("modal--wide");

  const body = el("div", { class: "settings-group" });
  const tabs = [
    { key: "general", label: "General" },
    { key: "computer", label: "Computer" },
    { key: "usage", label: "Usage" },
  ];

  const renderTab = () => {
    body.replaceChildren();
    if (state.settingsTab === "general") {
      body.appendChild(
        el("div", { class: "settings-row" }, [
          el("div", { class: "settings-row-copy" }, [
            el("strong", { text: "T3 Code connection" }),
            el("span", { text: data.t3?.ok ? `Connected · ${data.t3.version ?? "ready"}` : "Offline" }),
          ]),
          el("a", {
            class: "action-btn action-btn--subtle",
            href: data.t3UiUrl,
            target: "_blank",
            rel: "noopener noreferrer",
            text: "Open T3 ↗",
          }),
        ]),
      );
      body.appendChild(
        el("div", { class: "settings-row" }, [
          el("div", { class: "settings-row-copy" }, [
            el("strong", { text: "Live sync stream" }),
            el("span", { text: data.streamStatus === "connected" ? "Streaming real-time updates" : data.streamStatus || "Idle" }),
          ]),
          el("span", { class: `sync-dot ${data.streamStatus === "connected" ? "is-on" : "is-off"}` }),
        ]),
      );
      body.appendChild(
        el("div", { class: "settings-row" }, [
          el("div", { class: "settings-row-copy" }, [
            el("strong", { text: "Voice input" }),
            el("span", { text: data.voiceConfigured ? "xAI realtime configured (tap-only approvals)" : "Browser dictation fallback" }),
          ]),
          el("span", { class: "rail-meta", text: data.voiceConfigured ? "Live" : "Local" }),
        ]),
      );
      body.appendChild(
        el("div", { class: "settings-row" }, [
          el("div", { class: "settings-row-copy" }, [
            el("strong", { text: "Shortcuts" }),
            el("span", { text: "⌘, Settings · ⌘⇧I Agent details · Esc Close" }),
          ]),
        ]),
      );
    } else if (state.settingsTab === "computer") {
      body.appendChild(
        el("div", { class: "settings-row" }, [
          el("div", { class: "settings-row-copy" }, [
            el("strong", { text: "Browser & Secrets" }),
            el("span", { text: "Handled natively by T3 Code (preview_* browser with profiles + request_secret cards)." }),
          ]),
          el("a", {
            class: "action-btn action-btn--subtle",
            href: data.t3UiUrl,
            target: "_blank",
            rel: "noopener noreferrer",
            text: "Open T3 ↗",
          }),
        ]),
      );
      body.appendChild(
        el("div", { class: "settings-row" }, [
          el("div", { class: "settings-row-copy" }, [
            el("strong", { text: "Default T3 project" }),
            el("span", { text: data.defaultProjectConfigured ? "Configured for new bots" : "Not configured (preview mode)" }),
          ]),
        ]),
      );
    } else {
      const accounts = data.usage?.accounts ?? [];
      if (accounts.length === 0) {
        body.appendChild(el("p", { class: "details-empty", text: "No provider usage data reported yet." }));
      } else {
        for (const acc of accounts) {
          const group = el("div", {}, [
            el("div", { class: "quota-group-head" }, [
              el("strong", { text: acc.displayName }),
              el("span", { text: acc.driver }),
            ]),
          ]);
          for (const w of acc.windows) {
            const pct = Math.min(100, Math.max(0, w.usedPercent));
            group.appendChild(
              el("div", { class: "meter-row" }, [
                el("span", { class: "meter-label", text: w.label }),
                el("span", { class: "meter-val", text: `${pct}%` }),
                el("progress", { class: `meter-bar ${pct >= 75 ? "is-warm" : ""}`, max: "100", value: String(pct) }),
              ]),
            );
          }
          body.appendChild(group);
        }
      }
    }
  };

  const tabBar = el("div", { class: "settings-tabs", role: "tablist" });
  const renderTabs = () => {
    tabBar.replaceChildren(
      ...tabs.map((t) =>
        el("button", {
          type: "button",
          role: "tab",
          class: `settings-tab ${state.settingsTab === t.key ? "is-active" : ""}`,
          "aria-selected": String(state.settingsTab === t.key),
          text: t.label,
          onClick: () => {
            state.settingsTab = t.key;
            renderTabs();
            renderTab();
          },
        }),
      ),
    );
  };
  renderTabs();
  renderTab();

  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: "Settings" }),
    tabBar,
    body,
    el("div", { class: "modal-actions modal-actions--split" }, [
      el("span", { class: "rail-meta", text: `t3bot · ${data.bots.length} bot${data.bots.length === 1 ? "" : "s"}` }),
      el("button", { type: "button", class: "action-btn action-btn--subtle", text: "Done", onClick: closeModal }),
    ]),
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
}

/* Grok Bot adaptive Point & Chat: live screen capture (HTTPS/localhost) with instant image crop fallback (HTTP/mobile). */
function openCropOverlay(sourceCanvas) {
  const existing = document.getElementById("point-chat-overlay");
  if (existing) existing.remove();

  const overlay = el("div", { id: "point-chat-overlay", class: "point-overlay", role: "dialog", "aria-label": "Point and Chat" });
  const stage = el("div", { class: "point-stage" });
  const preview = document.createElement("canvas");
  preview.width = sourceCanvas.width;
  preview.height = sourceCanvas.height;
  preview.className = "point-canvas";
  preview.getContext("2d").drawImage(sourceCanvas, 0, 0);
  const box = el("div", { class: "point-selection", hidden: true });
  const hint = el("div", { class: "point-hint" }, [
    el("span", { text: "Drag a box around what you want to ask about" }),
    el("button", {
      type: "button",
      class: "text-btn",
      text: "Cancel",
      onClick: () => overlay.remove(),
    }),
  ]);
  stage.append(preview, box);
  overlay.append(hint, stage);
  document.body.appendChild(overlay);

  let start = null;
  let rect = null;

  const toStageCoords = (ev) => {
    const r = preview.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(r.width, ev.clientX - r.left)),
      y: Math.max(0, Math.min(r.height, ev.clientY - r.top)),
      w: r.width,
      h: r.height,
    };
  };

  preview.addEventListener("pointerdown", (ev) => {
    start = toStageCoords(ev);
    box.hidden = false;
    box.style.left = `${start.x}px`;
    box.style.top = `${start.y}px`;
    box.style.width = "0px";
    box.style.height = "0px";
    preview.setPointerCapture(ev.pointerId);
  });

  preview.addEventListener("pointermove", (ev) => {
    if (!start) return;
    const cur = toStageCoords(ev);
    const x = Math.min(start.x, cur.x);
    const y = Math.min(start.y, cur.y);
    const width = Math.abs(cur.x - start.x);
    const height = Math.abs(cur.y - start.y);
    rect = { x, y, width, height, viewW: cur.w, viewH: cur.h };
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;
  });

  const finishCrop = () => {
    if (!start) return;
    start = null;
    if (!rect || rect.width < 12 || rect.height < 12) {
      box.hidden = true;
      return;
    }
    const sx = sourceCanvas.width / rect.viewW;
    const sy = sourceCanvas.height / rect.viewH;
    const cw = Math.max(1, Math.round(rect.width * sx));
    const ch = Math.max(1, Math.round(rect.height * sy));
    const cropped = document.createElement("canvas");
    cropped.width = cw;
    cropped.height = ch;
    cropped.getContext("2d").drawImage(
      sourceCanvas,
      Math.round(rect.x * sx),
      Math.round(rect.y * sy),
      cw,
      ch,
      0,
      0,
      cw,
      ch,
    );
    cropped.toBlob(async (blob) => {
      overlay.remove();
      if (!blob) return;
      const file = new File([blob], `point-and-chat-${Date.now().toString(36)}.png`, { type: "image/png" });
      await uploadFiles([file]);
      document.querySelector(".composer-input")?.focus();
      showToast("Selected area attached — ask about it below.");
    }, "image/png");
  };

  preview.addEventListener("pointerup", finishCrop);
  preview.addEventListener("pointercancel", () => {
    start = null;
    box.hidden = true;
  });
}

async function startPointAndChat() {
  if (navigator.mediaDevices?.getDisplayMedia && window.isSecureContext) {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { cursor: "always" }, audio: false });
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      await new Promise((r) => setTimeout(r, 120));
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth || 1280;
      canvas.height = video.videoHeight || 720;
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      for (const track of stream.getTracks()) track.stop();
      openCropOverlay(canvas);
      return;
    } catch (err) {
      if (err?.name === "NotAllowedError") {
        showToast("Screen capture cancelled.");
        return;
      }
    }
  }
  // Adaptive fallback on plain HTTP or mobile browsers without getDisplayMedia: pick any screenshot/image and crop it.
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = "image/*";
  picker.addEventListener("change", () => {
    const file = picker.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      openCropOverlay(canvas);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      showToast("Could not open image.");
    };
    img.src = url;
  });
  showToast("Live screen capture needs HTTPS — pick a screenshot to select a region.");
  picker.click();
}

function openSkillModal(existing = null, { teachMode = false } = {}) {
  const isEdit = Boolean(existing);
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.add("modal--wide");

  const nameInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: teachMode ? "e.g. Export weekly invoices" : "e.g. Summarize inbox",
    required: "true",
    value: existing?.name ?? "",
  });
  const descInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "When should bots use this skill?",
    value: existing?.description ?? "",
  });
  const stepsInput = el("textarea", {
    class: "field-textarea",
    placeholder: "1. Open …\n2. Extract …\n3. Pause for approval before sending …",
    required: "true",
  });
  stepsInput.value = existing?.steps ?? "";
  const statusSelect = el("select", { class: "field-select", "aria-label": "Skill status" }, [
    el("option", { value: "draft", text: "Draft (test first)" }),
    el("option", { value: "ready", text: "Ready (reusable)" }),
  ]);
  statusSelect.value = existing?.status ?? "draft";

  const form = el("form", {
    class: "form-stack",
    onSubmit: async (ev) => {
      ev.preventDefault();
      try {
        await apiJson("/api/skills", {
          method: "POST",
          body: JSON.stringify({
            id: existing?.id,
            name: nameInput.value.trim(),
            description: descInput.value.trim(),
            steps: stepsInput.value.trim(),
            status: statusSelect.value,
          }),
        });
        showToast(isEdit ? "Skill updated." : teachMode ? "Draft skill saved — test it before automating." : "Skill saved.");
        closeModal();
        await refreshState();
      } catch (err) {
        showToast(err.message);
      }
    },
  }, [
    teachMode
      ? el("p", {
          class: "modal-note",
          text: "Capture the steps once as a Draft skill. Test it in chat with a bot, mark it Ready, then automate it as a Routine.",
        })
      : null,
    el("label", { class: "field" }, [el("span", { text: "Name" }), nameInput]),
    el("label", { class: "field" }, [el("span", { text: "Description" }), descInput]),
    el("label", { class: "field" }, [el("span", { text: "Steps & safety rules" }), stepsInput]),
    el("label", { class: "field" }, [el("span", { text: "Status" }), statusSelect]),
    el("div", { class: "modal-actions modal-actions--split" }, [
      isEdit
        ? el("button", {
            type: "button",
            class: "text-btn text-btn--danger",
            text: "Delete",
            onClick: async () => {
              if (!window.confirm(`Delete skill "${existing.name}"?`)) return;
              try {
                await apiJson(`/api/skills/${encodeURIComponent(existing.id)}`, { method: "DELETE" });
                closeModal();
                showToast("Skill deleted.");
                await refreshState();
              } catch (err) {
                showToast(err.message);
              }
            },
          })
        : el("span"),
      el("div", { class: "modal-actions-group" }, [
        el("button", { type: "button", class: "text-btn", text: "Cancel", onClick: closeModal }),
        el("button", { type: "submit", class: "action-btn", text: isEdit ? "Save" : "Save skill" }),
      ]),
    ]),
  ]);

  sheet.replaceChildren(
    el("h2", {
      id: "sheet-title",
      class: "modal-title",
      text: teachMode ? "Teach a task" : isEdit ? `Edit ${existing.name}` : "New skill",
    }),
    form,
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
  nameInput.focus();
}

function openComputerModal(bot) {
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.add("modal--wide");
  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: `${bot.name} · T3 Browser` }),
    el("p", {
      class: "details-empty",
      text: "Browser sessions, logins, and human takeover are handled directly by T3 Code's built-in browser (preview_* / t3 browser) and request_secret cards.",
    }),
    el("div", { class: "modal-actions modal-actions--split" }, [
      el("button", { type: "button", class: "text-btn", text: "Edit bot…", onClick: () => openBotModal(bot) }),
      el("a", {
        class: "action-btn",
        href: state.data?.t3UiUrl || "http://127.0.0.1:3773",
        target: "_blank",
        rel: "noopener noreferrer",
        text: "Open in T3 Code ↗",
      }),
    ]),
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
}

function openShortcutsModal() {
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.remove("modal--wide");
  const rows = [
    ["⌘K / ⌘P", "Command palette & search"],
    ["⌘⇧I", "Toggle bot details panel"],
    ["⌘,", "Global settings"],
    ["⌘/", "Keyboard shortcuts"],
    ["⌘V", "Paste screenshot into chat"],
    ["Esc", "Close active menu, modal, or panel"],
  ];
  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: "Keyboard shortcuts" }),
    el(
      "div",
      { class: "details-kv" },
      rows.map(([keys, label]) =>
        el("div", { class: "details-kv-row" }, [
          el("span", { text: label }),
          el("code", { text: keys }),
        ]),
      ),
    ),
    el("div", { class: "modal-actions" }, [
      el("button", { type: "button", class: "action-btn action-btn--subtle", text: "Done", onClick: closeModal }),
    ]),
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
}

function openSearchModal() {
  const data = state.data;
  if (!data) return;
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.remove("modal--wide");
  const input = el("input", {
    class: "field-input",
    type: "search",
    placeholder: "Search bots, skills, routines, or actions…",
    "aria-label": "Command palette",
  });
  const list = el("div", { class: "details-list" });
  const activeBot = botById(state.selectedBotId) ?? data.bots[0] ?? null;

  const buildItems = (q) => {
    const items = [];
    for (const bot of data.bots ?? []) {
      const lastMission = data.missions.find((m) => m.botId === bot.id);
      items.push({
        label: bot.name,
        sub: lastMission?.title ?? bot.role,
        icon: () => botAvatar(bot, botEffectiveStatus(bot.id)),
        run: () => setView("team", { botId: bot.id, missionId: lastMission?.id ?? null }),
      });
    }
    for (const sk of data.skills ?? []) {
      items.push({
        label: sk.name,
        sub: `Skill · ${sk.status}`,
        icon: ICONS.bookOpen,
        run: () => openSkillModal(sk),
      });
    }
    for (const rt of data.routines ?? []) {
      items.push({
        label: rt.name,
        sub: `Routine · ${rt.enabled === false ? "off" : "on"}`,
        icon: ICONS.clock,
        run: () => setView("routines"),
      });
    }
    const actions = [
      { label: "Point and Chat", sub: "Select a screen region to ask about", icon: ICONS.crosshair, run: () => void startPointAndChat() },
      { label: "Teach a task", sub: "Save steps as a reusable draft skill", icon: ICONS.disc, run: () => openSkillModal(null, { teachMode: true }) },
      { label: "New skill", sub: "Add to shared library", icon: ICONS.bookOpen, run: () => openSkillModal(null) },
      { label: "New routine", sub: "Schedule a heartbeat trigger", icon: ICONS.clock, run: () => openRoutineModal(activeBot?.id ?? null) },
      { label: "New bot", sub: "Create a teammate", icon: ICONS.plus, run: () => openBotModal(null) },
      { label: "Open settings", sub: "General, computer, usage (⌘,)", icon: ICONS.settings, run: () => openSettingsModal("general") },
      { label: "Keyboard shortcuts", sub: "View all shortcuts (⌘/)", icon: ICONS.keyboard, run: () => openShortcutsModal() },
    ];
    items.push(...actions);
    if (!q) return items.slice(0, 10);
    return items.filter((it) => `${it.label} ${it.sub}`.toLowerCase().includes(q)).slice(0, 12);
  };

  const renderList = () => {
    const matches = buildItems(input.value.trim().toLowerCase());
    list.replaceChildren(
      ...(matches.length === 0
        ? [el("p", { class: "details-empty", text: "No matching bots or commands." })]
        : matches.map((it) =>
            el("button", {
              type: "button",
              class: "palette-row",
              onClick: () => {
                closeModal();
                it.run();
              },
            }, [
              el("span", { class: "palette-icon" }, [it.icon()]),
              el("div", { class: "contact-body" }, [
                el("span", { class: "contact-name", text: it.label }),
                el("span", { class: "contact-preview", text: it.sub }),
              ]),
            ]),
          )),
    );
  };
  input.addEventListener("input", renderList);
  renderList();
  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: "Command palette" }),
    input,
    list,
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
  input.focus();
}

function toggleDetailsPane(force = null) {
  state.detailsOpen = force === null ? !state.detailsOpen : Boolean(force);
  renderTopbar();
  renderDetailsPane();
}

function renderDetailsPane() {
  const shell = document.getElementById("app-shell");
  const pane = document.getElementById("details-pane");
  const backdrop = document.getElementById("details-backdrop");
  if (!pane || !shell) return;
  const data = state.data;
  const bot = state.view === "team" ? botById(state.selectedBotId) ?? data?.bots?.[0] : null;
  const show = Boolean(state.detailsOpen && data && !state.needsPairing && bot);
  pane.hidden = !show;
  if (backdrop) {
    backdrop.hidden = !show;
    backdrop.onclick = () => toggleDetailsPane(false);
  }
  shell.classList.toggle("has-details", show);
  if (!show) {
    pane.replaceChildren();
    return;
  }

  const st = botEffectiveStatus(bot.id);
  const memories = data.botMemories?.[bot.id] ?? [];
  const botRoutines = (data.routines ?? []).filter((r) => r.botId === bot.id);
  const receipts = (data.receipts ?? []).filter((r) => r.botId === bot.id).slice(0, 6);
  const memInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "Add confirmed preference…",
    "aria-label": "Add standing memory",
  });
  const longDesc = (bot.description || "").length > 120;

  const content =
    state.detailsTab === "activity"
      ? [
          el("div", { class: "details-section" }, [
            el("span", { class: "details-section-title", text: "About" }),
            el("div", { class: "details-about-card" }, [
              el("p", {
                class: `details-about-text ${longDesc && !state.aboutExpanded ? "is-clamped" : ""}`,
                text: bot.description || `${bot.role} inside t3bot.`,
              }),
              longDesc
                ? el("button", {
                    type: "button",
                    class: "details-about-toggle",
                    text: state.aboutExpanded ? "Show less" : "Show more",
                    onClick: () => {
                      state.aboutExpanded = !state.aboutExpanded;
                      renderDetailsPane();
                    },
                  })
                : null,
            ]),
          ]),
          el("div", { class: "details-section" }, [
            el("div", { class: "details-section-head" }, [
              el("span", { class: "details-section-title", text: "Routines" }),
              el("button", {
                type: "button",
                class: "text-btn",
                text: "+ New",
                onClick: () => openRoutineModal(bot.id),
              }),
            ]),
            botRoutines.length === 0
              ? el("p", { class: "details-empty", text: "No routines yet." })
              : el(
                  "div",
                  { class: "details-card" },
                  botRoutines.map((rt) =>
                    el("div", { class: "routine-toggle-row" }, [
                      el("span", { class: "routine-row-icon", "aria-hidden": "true" }, [ICONS.clock()]),
                      el("div", { class: "routine-row-copy" }, [
                        el("strong", { text: rt.name }),
                        el("span", {
                          text:
                            rt.predicate?.kind === "interval_only"
                              ? `Every ${rt.intervalSec}s`
                              : rt.predicate?.kind === "http_status"
                                ? `HTTP ${rt.predicate.expectStatus}`
                                : "HTTP text watch",
                        }),
                      ]),
                      el("button", {
                        type: "button",
                        class: `ios-switch ${rt.enabled !== false ? "is-on" : ""}`,
                        role: "switch",
                        "aria-checked": String(rt.enabled !== false),
                        "aria-label": `Toggle ${rt.name}`,
                        onClick: async () => {
                          try {
                            await apiJson("/api/routines", {
                              method: "POST",
                              body: JSON.stringify({ ...rt, enabled: rt.enabled === false }),
                            });
                            await refreshState();
                          } catch (err) {
                            showToast(err.message);
                          }
                        },
                      }),
                    ]),
                  ),
                ),
          ]),
          el("div", { class: "details-section" }, [
            el("span", { class: "details-section-title", text: "Computer" }),
            el("button", {
              type: "button",
              class: "details-compact-row details-compact-btn",
              onClick: () => openComputerModal(bot),
            }, [
              el("div", { class: "details-compact-copy" }, [
                el("strong", { text: "Browser" }),
                el("span", { text: "T3 Code built-in" }),
              ]),
              el("span", {
                class: "details-compact-pill",
                title: "Handled by T3 Code built-in browser",
              }, [ICONS.monitor()]),
            ]),
          ]),
          el("div", { class: "details-section" }, [
            el("span", { class: "details-section-title", text: "Voice" }),
            el("div", { class: "details-compact-row" }, [
              el("div", { class: "details-compact-copy" }, [
                el("strong", { text: "Voice" }),
              ]),
              (() => {
                const storageKey = `t3bot_voice_${bot.id}`;
                const sel = el("select", { class: "details-voice-select", "aria-label": "Voice profile" }, [
                  el("option", { value: "browser", text: "Browser dictation" }),
                  el("option", { value: "eve", text: data.voiceConfigured ? "Eve (xAI)" : "Eve (needs key)" }),
                  el("option", { value: "ara", text: data.voiceConfigured ? "Ara (xAI)" : "Ara (needs key)" }),
                  el("option", { value: "rex", text: data.voiceConfigured ? "Rex (xAI)" : "Rex (needs key)" }),
                  el("option", { value: "sal", text: data.voiceConfigured ? "Sal (xAI)" : "Sal (needs key)" }),
                  el("option", { value: "leo", text: data.voiceConfigured ? "Leo (xAI)" : "Leo (needs key)" }),
                ]);
                try { sel.value = localStorage.getItem(storageKey) || (data.voiceConfigured ? "eve" : "browser"); } catch {}
                sel.addEventListener("change", () => {
                  try { localStorage.setItem(storageKey, sel.value); } catch {}
                  showToast(sel.value === "browser" || data.voiceConfigured ? `Voice set to ${sel.value}.` : "Saved — configure XAI_API_KEY for realtime voice.");
                });
                return sel;
              })(),
            ]),
          ]),
        ]
      : [
          el("div", { class: "details-section" }, [
            el("div", { class: "details-section-head" }, [
              el("span", { class: "details-section-title", text: "Skills" }),
              el("button", {
                type: "button",
                class: "text-btn",
                text: "+ Teach",
                onClick: () => openSkillModal(null, { teachMode: true }),
              }),
            ]),
            (data.skills ?? []).length === 0
              ? el("p", { class: "details-empty", text: "No skills saved yet. Use + → Teach a task." })
              : el(
                  "div",
                  { class: "details-list" },
                  (data.skills ?? []).map((sk) =>
                    el("div", { class: "details-item details-skill-item" }, [
                      el("div", { class: "details-item-main" }, [
                        el("strong", { text: sk.name }),
                        el("span", { text: `${sk.status === "ready" ? "Ready" : "Draft"}${sk.description ? ` · ${sk.description}` : ""}` }),
                      ]),
                      el("div", { class: "details-skill-actions" }, [
                        el("button", {
                          type: "button",
                          class: "text-btn",
                          title: "Test in chat",
                          text: "Test",
                          onClick: () => {
                            const inp = document.querySelector(".composer-input");
                            if (inp) {
                              inp.value = `Run skill "${sk.name}":\n${sk.steps}`;
                              inp.focus();
                            }
                            toggleDetailsPane(false);
                          },
                        }),
                        el("button", {
                          type: "button",
                          class: "text-btn",
                          title: "Schedule as routine",
                          text: "Automate",
                          onClick: () => openRoutineModal(bot.id, { name: sk.name, prompt: `Execute skill "${sk.name}":\n${sk.steps}` }),
                        }),
                        el("button", {
                          type: "button",
                          class: "text-btn",
                          title: "Edit skill",
                          text: "Edit",
                          onClick: () => openSkillModal(sk),
                        }),
                      ]),
                    ]),
                  ),
                ),
          ]),
          el("div", { class: "details-section" }, [
            el("div", { class: "details-section-head" }, [
              el("span", { class: "details-section-title", text: "Notes" }),
              el("button", {
                type: "button",
                class: "text-btn",
                text: "+ New note",
                onClick: () => openNoteModal(null),
              }),
            ]),
            (() => {
              const notes = state.notes ?? [];
              if (notes.length === 0) {
                return el("p", {
                  class: "details-empty",
                  text: "Shared Markdown knowledge (.data/notes/, Obsidian-compatible).",
                });
              }
              return el(
                "div",
                { class: "details-list" },
                notes.map((n) =>
                  el("div", { class: "details-item details-skill-item" }, [
                    el("div", { class: "details-item-main" }, [
                      el("strong", { text: n.title || n.path }),
                      el("span", { text: n.path }),
                    ]),
                    el("div", { class: "details-skill-actions" }, [
                      el("button", {
                        type: "button",
                        class: "text-btn",
                        text: "Open",
                        onClick: () => openNoteModal(n.path),
                      }),
                    ]),
                  ]),
                ),
              );
            })(),
          ]),
          el("div", { class: "details-section" }, [
            el("div", { class: "details-section-head" }, [
              el("span", { class: "details-section-title", text: "Memory" }),
              el("span", { class: "rail-meta", text: String(memories.length) }),
            ]),
            el("div", { class: "details-list" }, [
              ...(memories.length === 0
                ? [el("p", { class: "details-empty", text: "What this bot knows about you. Only you can confirm rules." })]
                : memories.map((entry) =>
                    el("div", { class: "details-item" }, [
                      el("span", { text: entry.text }),
                      el("div", { class: "details-skill-actions" }, [
                        el("button", {
                          type: "button",
                          class: "text-btn",
                          text: "Edit",
                          onClick: () => openEditMemoryModal(bot, entry),
                        }),
                        el("button", {
                          type: "button",
                          class: "text-btn text-btn--danger",
                          text: "×",
                          "aria-label": "Delete memory",
                          onClick: async () => {
                            try {
                              await apiJson(
                                `/api/bots/${encodeURIComponent(bot.id)}/memory/${encodeURIComponent(entry.id)}`,
                                { method: "DELETE" },
                              );
                              await refreshState();
                            } catch (err) {
                              showToast(err.message);
                            }
                          },
                        }),
                      ]),
                    ]),
                  )),
            ]),
            el("form", {
              class: "details-memory-form",
              onSubmit: async (ev) => {
                ev.preventDefault();
                const text = memInput.value.trim();
                if (!text) return;
                try {
                  await apiJson(`/api/bots/${encodeURIComponent(bot.id)}/memory`, {
                    method: "POST",
                    body: JSON.stringify({ text, userConfirmed: true }),
                  });
                  memInput.value = "";
                  showToast("Saved to standing memory.");
                  await refreshState();
                } catch (err) {
                  showToast(err.message);
                }
              },
            }, [
              memInput,
              el("button", { type: "submit", class: "action-btn action-btn--subtle", text: "Save" }),
            ]),
          ]),
          el("div", { class: "details-section" }, [
            el("span", { class: "details-section-title", text: "Permissions" }),
            el("div", { class: "details-kv" }, [
              el("div", { class: "details-kv-row" }, [
                el("span", { text: "Tiers" }),
                el("span", { text: (bot.allowedTiers ?? []).join(", ") || "none" }),
              ]),
              el("div", { class: "details-kv-row" }, [
                el("span", { text: "Approval" }),
                el("span", { text: (bot.approvalRequiredTiers ?? []).join(", ") || "none" }),
              ]),
              el("div", { class: "details-kv-row" }, [
                el("span", { text: "Model" }),
                el("span", { text: bot.model?.model || "Default" }),
              ]),
              el("div", { class: "details-kv-row" }, [
                el("span", { text: "Project" }),
                el("span", { text: bot.t3Project ? bot.t3Project.split("/").pop() : "Preview" }),
              ]),
            ]),
          ]),
          el("div", { class: "details-section" }, [
            el("span", { class: "details-section-title", text: "Recent approvals" }),
            receipts.length === 0
              ? el("p", { class: "details-empty", text: "No approvals recorded yet." })
              : el(
                  "div",
                  { class: "details-list" },
                  receipts.map((rc) =>
                    el("div", { class: "details-item" }, [
                      el("div", { class: "details-item-main" }, [
                        el("strong", { text: rc.summary }),
                        el("span", { text: rc.decision === "approve_once" ? "Approved once" : "Declined" }),
                      ]),
                    ]),
                  ),
                ),
          ]),
        ];

  pane.replaceChildren(
    el("div", { class: "details-head" }, [
      el("button", {
        type: "button",
        class: "topbar-icon-btn",
        "aria-label": "Edit bot settings",
        title: "Edit profile…",
        onClick: () => openBotModal(bot),
      }, [ICONS.settings()]),
      el("button", {
        type: "button",
        class: "topbar-icon-btn",
        "aria-label": "Close details",
        title: "Close (Esc)",
        onClick: () => toggleDetailsPane(false),
      }, [ICONS.close()]),
    ]),
    el("div", { class: "details-hero" }, [
      botAvatar(bot, st),
      el("h2", { class: "details-hero-name", text: bot.name }),
      el("div", { class: "details-tabs", role: "tablist" }, [
        el("button", {
          type: "button",
          role: "tab",
          class: `details-tab ${state.detailsTab === "activity" ? "is-active" : ""}`,
          "aria-selected": String(state.detailsTab === "activity"),
          text: "Activity",
          onClick: () => {
            state.detailsTab = "activity";
            renderDetailsPane();
          },
        }),
        el("button", {
          type: "button",
          role: "tab",
          class: `details-tab ${state.detailsTab === "library" ? "is-active" : ""}`,
          "aria-selected": String(state.detailsTab === "library"),
          text: "Library",
          onClick: () => {
            state.detailsTab = "library";
            renderDetailsPane();
          },
        }),
      ]),
    ]),
    ...content,
    el("div", { class: "details-footer" }, [
      el("button", {
        type: "button",
        class: "text-btn",
        text: "Edit profile…",
        onClick: () => openBotModal(bot),
      }),
      el("button", {
        type: "button",
        class: "text-btn text-btn--danger",
        text: "Delete",
        onClick: async () => {
          if (!window.confirm(`Delete "${bot.name}" and its routines?`)) return;
          try {
            await apiJson(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "DELETE" });
            state.detailsOpen = false;
            state.selectedBotId = null;
            state.selectedMissionId = null;
            showToast(`Deleted ${bot.name}.`);
            await refreshState();
          } catch (err) {
            showToast(err.message);
          }
        },
      }),
    ]),
  );
}

function renderRail() {
  const data = state.data;
  if (!data) return;

  const needs = countNeedsYou();
  const dotEl = document.getElementById("nav-count-today");
  if (dotEl) dotEl.hidden = needs === 0;
  document.getElementById("mobile-today-dot").hidden = needs === 0;
  document.getElementById("t3-live-dot").className = `sync-dot ${data.t3?.ok ? "is-on" : "is-off"}`;

  const setIcon = (id, fn) => {
    const slot = document.getElementById(id);
    if (slot && !slot.hasChildNodes()) slot.appendChild(fn());
  };
  setIcon("rail-new-bot-btn", ICONS.plus);
  setIcon("rail-search-btn", ICONS.search);
  setIcon("rail-inbox-icon", ICONS.inbox);
  setIcon("rail-routines-btn", ICONS.apps);

  for (const btn of document.querySelectorAll("[data-view]")) {
    btn.classList.toggle("is-active", btn.dataset.view === state.view);
  }

  const list = document.getElementById("rail-bots");
  list.replaceChildren();
  for (const bot of data.bots) {
    const st = botEffectiveStatus(bot.id);
    const lastMission = data.missions.find((m) => m.botId === bot.id);
    list.appendChild(
      el("button", {
        type: "button",
        class: `rail-avatar-btn ${state.view === "team" && state.selectedBotId === bot.id ? "is-active" : ""}`,
        title: bot.name,
        "aria-label": bot.name,
        onClick: () => setView("team", { botId: bot.id, missionId: lastMission?.id ?? null }),
        onContextmenu: (ev) => openBotContextMenu(ev, bot, lastMission),
      }, [botAvatar(bot, st)]),
    );
  }
}

function renderTopbar() {
  const left = document.getElementById("topbar-left");
  const center = document.getElementById("topbar-center");
  const right = document.getElementById("topbar-right");
  left.replaceChildren();
  if (center) center.replaceChildren();
  right.replaceChildren();

  const data = state.data;
  if (!data) return;

  if (state.view === "team") {
    const bot = botById(state.selectedBotId) ?? data.bots[0];
    const mission =
      data.missions.find((m) => m.id === state.selectedMissionId && m.botId === bot?.id) ??
      data.missions.find((m) => m.botId === bot?.id);
    const st = botEffectiveStatus(bot?.id);

    left.appendChild(
      el("button", {
        type: "button",
        class: `topbar-icon-btn ${state.detailsOpen ? "is-active" : ""}`,
        "aria-label": "Toggle details",
        title: "Details (⌘⇧I)",
        onClick: () => toggleDetailsPane(),
      }, [ICONS.panelLeft()]),
    );
    if (mission?.status === "working") {
      left.appendChild(
        el("button", {
          type: "button",
          class: "text-btn",
          text: "Stop",
          onClick: async () => {
            const res = await apiJson(`/api/missions/${encodeURIComponent(mission.id)}/stop`, { method: "POST" });
            showToast(res.stoppedRemote ? "Bot stopped." : "Paused locally — open T3 Code to halt active run.");
            await refreshState();
          },
        }),
      );
    }

    if (center) {
      center.appendChild(
        el("button", {
          type: "button",
          class: `topbar-center-pill ${state.detailsOpen ? "is-open" : ""}`,
          title: "Bot details (⌘⇧I)",
          "aria-expanded": String(state.detailsOpen),
          onClick: () => toggleDetailsPane(),
        }, [
          botAvatar(bot, st === "idle" ? null : st),
          el("span", { text: bot?.name ?? "t3bot" }),
        ]),
      );
    }

    right.appendChild(
      el("button", {
        type: "button",
        class: "topbar-share-pill",
        text: "Share",
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(location.href);
            showToast("Link copied.");
          } catch {
            showToast(location.href);
          }
        },
      }),
    );
    right.appendChild(
      el("a", {
        class: "topbar-icon-btn",
        href: data.t3UiUrl,
        target: "_blank",
        rel: "noopener noreferrer",
        title: "Open in T3 Code",
        "aria-label": "Open in T3 Code",
      }, [ICONS.ext()]),
    );
  } else {
    left.appendChild(
      el("span", {
        class: "rail-meta",
        text: data.t3?.ok ? `T3 ${data.t3.version}` : "T3 offline",
      }),
    );
    right.appendChild(
      el("button", {
        type: "button",
        class: "text-btn",
        text: "Refresh",
        onClick: () => refreshState().catch((e) => showToast(e.message)),
      }),
    );
  }
}

const MAX_UPLOAD_FILES = 8;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOAD_ACCEPT = "image/*,.pdf,.txt,.md,.csv,.json,.xml,.yaml,.yml,.log,.html,.css,.js,.ts,.tsx,.jsx,.py,.sh,.sql,.zip";

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  const remaining = MAX_UPLOAD_FILES - state.pendingAttachments.length;
  if (remaining <= 0) {
    showToast(`Maximum ${MAX_UPLOAD_FILES} attachments per message.`);
    return;
  }
  const batch = files.slice(0, remaining);
  state.uploadingCount += batch.length;
  renderComposer();
  for (const file of batch) {
    try {
      if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) {
        showToast(`${file.name}: max file size is 10 MB.`);
        continue;
      }
      const dataBase64 = await readFileAsBase64(file);
      const res = await apiJson("/api/uploads", {
        method: "POST",
        body: JSON.stringify({
          name: file.name || "attachment",
          mimeType: file.type || "application/octet-stream",
          dataBase64,
        }),
      });
      state.pendingAttachments.push(res.attachment);
    } catch (err) {
      showToast(err.message);
    } finally {
      state.uploadingCount = Math.max(0, state.uploadingCount - 1);
      renderComposer();
    }
  }
}

function renderComposer() {
  const dock = document.getElementById("composer-dock");
  const prevInput = dock.querySelector(".composer-input");
  const draftText = prevInput ? prevInput.value : "";
  const hadFocus = prevInput && document.activeElement === prevInput;
  dock.replaceChildren();
  const data = state.data;
  if (!data || state.needsPairing || state.view === "routines") return;

  const activeBot = botById(state.selectedBotId) ?? data.bots[0];
  const activeMission =
    state.view === "team"
      ? data.missions.find((m) => m.id === state.selectedMissionId && m.botId === activeBot?.id) ??
        data.missions.find((m) => m.botId === activeBot?.id)
      : null;

  const botPicker =
    state.view === "today"
      ? (() => {
          const sel = el("select", { class: "composer-bot-select", "aria-label": "Choose bot" });
          for (const b of data.bots) sel.appendChild(el("option", { value: b.id, text: b.name }));
          sel.value = activeBot?.id ?? data.bots[0]?.id ?? "";
          return sel;
        })()
      : null;

  const fileInput = el("input", {
    type: "file",
    class: "sr-only",
    multiple: "true",
    accept: UPLOAD_ACCEPT,
    "aria-label": "Attach files",
    onChange: (ev) => {
      void uploadFiles(ev.target.files);
      ev.target.value = "";
    },
  });

  const input = el("input", {
    class: "composer-input",
    type: "text",
    placeholder: state.view === "team" ? `Message ${activeBot?.name ?? "bot"}…` : "Give a bot a mission…",
    "aria-label": "Message",
    value: draftText,
    onPaste: (ev) => {
      const files = Array.from(ev.clipboardData?.files ?? []);
      if (files.length > 0) {
        ev.preventDefault();
        void uploadFiles(files);
      }
    },
  });

  const submit = async (ev) => {
    ev.preventDefault();
    if (state.uploadingCount > 0) return;
    const text = input.value.trim();
    const attachments = state.pendingAttachments.map((a) => ({ id: a.id }));
    if (!text && attachments.length === 0) return;
    try {
      if (state.view === "team" && activeMission) {
        const res = await apiJson(`/api/missions/${encodeURIComponent(activeMission.id)}/messages`, {
          method: "POST",
          body: JSON.stringify({ text, attachments }),
        });
        input.value = "";
        state.pendingAttachments = [];
        if (res.rolledOver) {
          showToast("Continued in a fresh thread (context preserved).");
        }
        await refreshState();
      } else {
        const targetBotId = botPicker ? botPicker.value : activeBot.id;
        const res = await apiJson(`/api/bots/${encodeURIComponent(targetBotId)}/missions`, {
          method: "POST",
          body: JSON.stringify({ prompt: text, attachments }),
        });
        input.value = "";
        state.pendingAttachments = [];
        showToast(res.mode === "live" ? "Started on T3 Code." : "Mission queued.");
        await refreshState();
        setView("team", { botId: res.mission.botId, missionId: res.mission.id });
      }
    } catch (err) {
      showToast(err.message);
    }
  };

  if (state.pendingAttachments.length > 0 || state.uploadingCount > 0) {
    dock.appendChild(
      el("div", { class: "attachment-tray" }, [
        ...state.pendingAttachments.map((att) => {
          const isImg = att.mimeType?.startsWith("image/");
          return el("div", { class: "attachment-chip" }, [
            isImg
              ? el("img", { class: "attachment-thumb", src: att.url, alt: att.name })
              : el("span", { class: "attachment-file-icon" }, [ICONS.fileText()]),
            el("div", { class: "attachment-chip-copy" }, [
              el("strong", { text: att.name }),
              el("span", { text: formatFileSize(att.sizeBytes) }),
            ]),
            el("button", {
              type: "button",
              class: "attachment-remove",
              "aria-label": `Remove ${att.name}`,
              onClick: () => {
                state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== att.id);
                renderComposer();
              },
            }, [ICONS.close()]),
          ]);
        }),
        state.uploadingCount > 0
          ? el("div", { class: "attachment-chip attachment-chip--uploading" }, [
              el("span", { text: `Uploading ${state.uploadingCount}…` }),
            ])
          : null,
      ]),
    );
  }

  dock.appendChild(
    el("form", { class: "composer-pill", onSubmit: submit }, [
      fileInput,
      el("button", {
        type: "button",
        class: "composer-plus-btn",
        "aria-label": "Add to chat",
        title: "Attach, Point and Chat, or Teach a task",
        onClick: (ev) => {
          const menu = document.getElementById("context-menu");
          if (!menu) return;
          if (!menu.hidden && menu.dataset.source === "composer-plus") {
            closeContextMenu();
            return;
          }
          menu.dataset.source = "composer-plus";
          menu.replaceChildren(
            el("button", {
              type: "button",
              class: "context-menu-item",
              role: "menuitem",
              onClick: () => {
                closeContextMenu();
                fileInput.click();
              },
            }, [ICONS.paperclip(), el("span", { text: "Attach files" })]),
            el("button", {
              type: "button",
              class: "context-menu-item",
              role: "menuitem",
              onClick: () => {
                closeContextMenu();
                void startPointAndChat();
              },
            }, [ICONS.crosshair(), el("span", { text: "Point and Chat" })]),
            el("button", {
              type: "button",
              class: "context-menu-item context-menu-item--record",
              role: "menuitem",
              onClick: () => {
                closeContextMenu();
                openSkillModal(null, { teachMode: true });
              },
            }, [ICONS.disc(), el("span", { text: "Teach a task" })]),
          );
          menu.hidden = false;
          const r = ev.currentTarget.getBoundingClientRect();
          menu.style.left = `${Math.max(12, Math.min(r.left, window.innerWidth - 210))}px`;
          menu.style.top = `${Math.max(12, r.top - 122)}px`;
        },
      }, [ICONS.plus()]),
      botPicker,
      input,
      el("button", {
        type: "button",
        class: "icon-circle",
        "aria-label": "Voice mode",
        title: "Voice mode",
        onClick: () => {
          if (state.voiceOpen) stopVoiceMode();
          else startVoiceMode();
        },
      }, [ICONS.mic()]),
      el("button", {
        type: "submit",
        class: "icon-circle icon-circle--send",
        "aria-label": "Send",
        disabled: state.uploadingCount > 0,
      }, [ICONS.arrowUp()]),
    ]),
  );
  if (hadFocus) input.focus();
}

function renderToday() {
  const data = state.data;
  const wrap = el("div");
  wrap.appendChild(el("h1", { class: "view-heading", text: "Today" }));
  wrap.appendChild(el("p", { class: "view-lead", text: "What needs your decision and what your team is on." }));

  const waiting = el("div", { class: "row-list" });
  let waitingCount = 0;

  for (const ap of data.approvals ?? []) {
    waitingCount += 1;
    waiting.appendChild(
      el("button", {
        type: "button",
        class: "inbox-row",
        "data-approval-key": ap.requestId,
        onClick: () =>
          openApprovalSheet({
            who: "T3 Code agent",
            what: ap.summary || ap.kind,
            withWhat: "Active T3 tool",
            scope: "Once · expires in 10 min",
            onApprove: async () => {
              beginCardResolve(ap.requestId, "approve_once");
              await apiJson(`/api/approvals/${encodeURIComponent(ap.requestId)}`, {
                method: "POST",
                body: JSON.stringify({
                  decision: "approve_once",
                  userApproved: true,
                  contentHash: ap.contentHash,
                  summary: ap.summary,
                }),
              });
              showToast("Approved once.");
            },
            afterApprove: () => finishCardResolve(ap.requestId, "approve_once"),
            onDeny: async () => {
              beginCardResolve(ap.requestId, "deny");
              await apiJson(`/api/approvals/${encodeURIComponent(ap.requestId)}`, {
                method: "POST",
                body: JSON.stringify({
                  decision: "deny",
                  userApproved: true,
                  contentHash: ap.contentHash,
                  summary: ap.summary,
                }),
              });
              showToast("Declined safely.");
            },
            afterDeny: () => finishCardResolve(ap.requestId, "deny"),
            onError: () => cancelCardResolve(ap.requestId),
          }),
      }, [
        botAvatar(null, "waiting_approval"),
        el("div", { class: "inbox-row-main" }, [
          el("span", { class: "inbox-row-title", text: ap.summary || "Action awaiting approval" }),
          el("span", { class: "inbox-row-sub", text: `T3 Code · ${ap.kind} · waiting for approval` }),
        ]),
        el("span", { class: "inbox-row-right" }, [
          el("span", { class: "row-dot row-dot--gate" }),
          el("span", { text: "Review" }),
        ]),
      ]),
    );
  }

  for (const m of data.missions) {
    if (m.status !== "waiting_approval" && m.status !== "waiting_input") continue;
    waitingCount += 1;
    const bot = botById(m.botId);
    const dotCls = m.status === "waiting_approval" ? "row-dot--gate" : "row-dot--amber";
    waiting.appendChild(
      el("button", {
        type: "button",
        class: "inbox-row",
        onClick: () => setView("team", { botId: m.botId, missionId: m.id }),
      }, [
        botAvatar(bot, m.status),
        el("div", { class: "inbox-row-main" }, [
          el("span", { class: "inbox-row-title", text: m.title }),
          el("span", { class: "inbox-row-sub", text: `${bot?.name ?? m.botId} · ${statusPlainText(m.status)}` }),
        ]),
        el("span", { class: "inbox-row-right" }, [
          el("span", { class: `row-dot ${dotCls}` }),
          el("span", { text: relativeTime(m.updatedAt) }),
        ]),
      ]),
    );
  }

  if (waitingCount > 0) {
    wrap.appendChild(el("div", { class: "group-label", text: "Waiting for you" }));
    wrap.appendChild(waiting);
  }

  wrap.appendChild(
    el("div", { class: "group-head-row" }, [
      el("div", { class: "group-label", text: "Team" }),
      el("button", {
        type: "button",
        class: "text-btn",
        text: "+ New bot",
        onClick: () => openBotModal(null),
      }),
    ]),
  );
  const teamList = el("div", { class: "row-list" });
  for (const bot of data.bots) {
    const st = botEffectiveStatus(bot.id);
    const m = data.missions.find((item) => item.botId === bot.id);
    teamList.appendChild(
      el("button", {
        type: "button",
        class: "inbox-row",
        onClick: () => setView("team", { botId: bot.id, missionId: m?.id ?? null }),
      }, [
        botAvatar(bot, st),
        el("div", { class: "inbox-row-main" }, [
          el("span", { class: "inbox-row-title", text: bot.name }),
          el("span", { class: "inbox-row-sub", text: m?.title ?? bot.role }),
        ]),
        el("span", { class: "inbox-row-right", text: m ? relativeTime(m.updatedAt) : "" }),
      ]),
    );
  }
  wrap.appendChild(teamList);
  return wrap;
}

function formatElapsed(sinceIso) {
  const start = Date.parse(sinceIso || "");
  if (!Number.isFinite(start)) return "";
  const secs = Math.max(0, Math.floor((Date.now() - start) / 1000));
  if (secs < 60) return `Working for ${secs} s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `Working for ${mins} m ${rem} s`;
}

let thinkingTickTimer = null;

function stopThinkingTick() {
  if (thinkingTickTimer) {
    clearInterval(thinkingTickTimer);
    thinkingTickTimer = null;
  }
}

function startThinkingTick() {
  stopThinkingTick();
  const nodes = document.querySelectorAll(".thinking-elapsed[data-since]");
  if (nodes.length === 0) return;
  thinkingTickTimer = setInterval(() => {
    const active = document.querySelectorAll(".thinking-elapsed[data-since]");
    if (active.length === 0) {
      stopThinkingTick();
      return;
    }
    for (const node of active) {
      node.textContent = formatElapsed(node.dataset.since);
    }
  }, 1000);
}

function renderThinkingIndicator(mission) {
  const since = mission.updatedAt || new Date().toISOString();
  return el("div", { class: "thinking-block", role: "status", "aria-live": "polite" }, [
    el("span", {
      class: "thinking-elapsed",
      dataset: { since },
      text: formatElapsed(since),
    }),
    el("div", { class: "thinking-row" }, [
      el("span", { class: "thinking-icon", "aria-hidden": "true" }, [ICONS.brain()]),
      el("span", { class: "thinking-label", text: "Thinking" }),
    ]),
  ]);
}

function renderTeam() {
  const data = state.data;
  const bot = botById(state.selectedBotId) ?? data.bots[0];
  const botMissions = data.missions.filter((m) => m.botId === bot?.id);
  const mission =
    botMissions.find((m) => m.id === state.selectedMissionId) ?? botMissions[0] ?? null;

  const feed = el("div", { class: "feed" });
  if (!mission) {
    feed.appendChild(
      el("p", {
        class: "empty-copy",
        text: `Send a message below to give ${bot?.name ?? "this bot"} a mission.`,
      }),
    );
    return feed;
  }

  const entries = data.timelines?.[mission.id] ?? [];
  for (const entry of entries) {
    if (entry.kind === "message" && entry.payload) {
      const s = entry.payload.sender;
      if (s === "bot") {
        feed.appendChild(el("div", { class: "msg-bot" }, [renderMarkdown(entry.payload.text)]));
      } else if (s === "user") {
        const atts = Array.isArray(entry.payload.attachments) ? entry.payload.attachments : [];
        if (atts.length > 0) {
          feed.appendChild(
            el(
              "div",
              { class: "msg-attachments" },
              atts.map((att) =>
                att.mimeType?.startsWith("image/")
                  ? el("a", {
                      class: "msg-att-img-link",
                      href: att.url,
                      target: "_blank",
                      rel: "noopener noreferrer",
                      title: att.name,
                    }, [el("img", { class: "msg-att-img", src: att.url, alt: att.name })])
                  : el("a", {
                      class: "msg-att-file",
                      href: att.url,
                      target: "_blank",
                      rel: "noopener noreferrer",
                    }, [
                      ICONS.fileText(),
                      el("span", { text: att.name }),
                      el("span", { class: "msg-att-size", text: formatFileSize(att.sizeBytes) }),
                    ]),
              ),
            ),
          );
        }
        feed.appendChild(el("div", { class: "msg-user", text: entry.payload.text }));
      } else {
        feed.appendChild(el("div", { class: "msg-sys", text: entry.payload.text }));
      }
    } else if (entry.kind === "card" && entry.payload) {
      feed.appendChild(renderCard(entry.payload, mission));
    }
  }
  if (mission.status === "working") {
    feed.appendChild(renderThinkingIndicator(mission));
  }
  return feed;
}

function renderRoutines() {
  const data = state.data;
  const wrap = el("div");
  wrap.appendChild(el("h1", { class: "view-heading", text: "Routines" }));
  wrap.appendChild(el("p", { class: "view-lead", text: "Deterministic heartbeats, T3 workflows, and provider usage." }));

  wrap.appendChild(
    el("div", { class: "group-head-row" }, [
      el("div", { class: "group-label", text: "Heartbeats" }),
      el("button", {
        type: "button",
        class: "text-btn",
        text: "+ New routine",
        onClick: () => openRoutineModal(),
      }),
    ]),
  );
  const routines = data.routines ?? [];
  const rStates = data.routineStates ?? {};
  if (routines.length === 0) {
    wrap.appendChild(
      el("p", {
        class: "empty-copy",
        text: "No heartbeat routines yet. Add a check to wake a bot only when something changes.",
      }),
    );
  } else {
    const rList = el("div", { class: "row-list" });
    for (const rt of routines) {
      const bot = botById(rt.botId);
      const st = rStates[rt.id];
      const predLabel =
        rt.predicate?.kind === "http_status"
          ? `HTTP ${rt.predicate.expectStatus}`
          : rt.predicate?.kind === "http_contains"
            ? "HTTP text"
            : `Every ${rt.intervalSec}s`;
      const stateLabel =
        st?.lastPredicateOk === true
          ? "ok"
          : st?.lastPredicateOk === false
            ? "changed"
            : "pending";
      const subParts = [
        bot?.name ?? rt.botId,
        predLabel,
        `${st?.runsToday ?? 0}/${rt.maxRunsPerDay} today`,
        stateLabel,
      ];
      if (st?.lastCheckAt) subParts.push(relativeTime(st.lastCheckAt));
      rList.appendChild(
        el("div", { class: "inbox-row" }, [
          el("div", { class: "inbox-row-main" }, [
            el("span", { class: "inbox-row-title", text: rt.name }),
            el("span", { class: "inbox-row-sub", text: subParts.join(" · ") }),
          ]),
          el("div", { class: "row-actions" }, [
            el("button", {
              type: "button",
              class: "text-btn",
              text: "Run",
              onClick: async () => {
                try {
                  const res = await apiJson(`/api/routines/${encodeURIComponent(rt.id)}/run`, { method: "POST" });
                  showToast(
                    res.evaluation?.triggered
                      ? `Triggered: ${res.evaluation.reason}`
                      : `Checked: ${res.evaluation?.reason || "no change"}`,
                  );
                  await refreshState();
                } catch (err) {
                  showToast(err.message);
                }
              },
            }),
            el("button", {
              type: "button",
              class: "text-btn text-btn--danger",
              text: "Delete",
              onClick: async () => {
                try {
                  await apiJson(`/api/routines/${encodeURIComponent(rt.id)}`, { method: "DELETE" });
                  showToast(`Deleted ${rt.name}.`);
                  await refreshState();
                } catch (err) {
                  showToast(err.message);
                }
              },
            }),
          ]),
        ]),
      );
    }
    wrap.appendChild(rList);
  }

  wrap.appendChild(el("div", { class: "group-label", text: "Workflows" }));
  const runs = data.workflowRuns ?? [];
  if (runs.length === 0) {
    wrap.appendChild(
      el("p", {
        class: "empty-copy",
        text: "No workflow runs yet. Workflows added in T3 Code appear here automatically.",
      }),
    );
  } else {
    const list = el("div", { class: "row-list" });
    for (const r of runs) {
      list.appendChild(
        el("div", { class: "inbox-row" }, [
          el("div", { class: "inbox-row-main" }, [
            el("span", { class: "inbox-row-title", text: r.title || r.workflow }),
            el("span", { class: "inbox-row-sub", text: r.workflow }),
          ]),
          el("span", { class: "inbox-row-right", text: r.status || "recorded" }),
        ]),
      );
    }
    wrap.appendChild(list);
  }

  wrap.appendChild(el("div", { class: "group-label", text: "Webhook Triggers (T3)" }));
  const hooks = data.workflowHooks ?? [];
  if (hooks.length === 0) {
    wrap.appendChild(
      el("p", {
        class: "empty-copy",
        text: "No T3 workflow hooks configured.",
      }),
    );
  } else {
    const hookList = el("div", { class: "row-list" });
    for (const hook of hooks) {
      hookList.appendChild(
        el("div", { class: "inbox-row" }, [
          el("div", { class: "inbox-row-main" }, [
            el("span", {
              class: "inbox-row-title",
              text: hook.name ? `${hook.workflow} · ${hook.name}` : hook.workflow,
            }),
            el("span", { class: "inbox-row-sub", text: hook.pathPreview }),
          ]),
          el("span", { class: "inbox-row-right", text: "ready" }),
        ]),
      );
    }
    wrap.appendChild(hookList);
  }

  wrap.appendChild(el("div", { class: "group-label", text: "Usage" }));
  const qList = el("div", { class: "quota-list" });
  for (const acc of data.usage?.accounts ?? []) {
    const group = el("div", {}, [
      el("div", { class: "quota-group-head" }, [
        el("strong", { text: acc.displayName }),
        el("span", { text: acc.driver }),
      ]),
    ]);
    for (const w of acc.windows) {
      const pct = Math.min(100, Math.max(0, w.usedPercent));
      group.appendChild(
        el("div", { class: "meter-row" }, [
          el("span", { class: "meter-label", text: w.label }),
          el("span", { class: "meter-val", text: `${pct}%` }),
          el("progress", { class: `meter-bar ${pct >= 75 ? "is-warm" : ""}`, max: "100", value: String(pct) }),
        ]),
      );
    }
    qList.appendChild(group);
  }
  wrap.appendChild(qList);
  return wrap;
}

function renderPairing() {
  const input = el("input", {
    class: "pair-input",
    type: "password",
    placeholder: "One-time pairing token",
    "aria-label": "Pairing token",
  });
  return el("div", { class: "pair-box" }, [
    el("h1", { class: "view-heading", text: "Pair device" }),
    el("p", { class: "view-lead", text: "Enter the one-time token printed when t3bot started." }),
    el("form", {
      onSubmit: async (ev) => {
        ev.preventDefault();
        const token = input.value.trim();
        if (!token) return;
        try {
          await apiJson("/api/pair", { method: "POST", body: JSON.stringify({ token }) });
          state.needsPairing = false;
          await refreshState();
          connectEvents();
          showToast("Paired.");
        } catch (err) {
          showToast(err.message);
        }
      },
    }, [
      input,
      el("div", { class: "pair-actions" }, [el("button", { type: "submit", class: "action-btn", text: "Pair" })]),
    ]),
  ]);
}

function renderAll() {
  renderRail();
  renderTopbar();
  renderComposer();
  renderDetailsPane();

  const main = document.getElementById("main-view");
  main.replaceChildren();
  if (state.needsPairing) {
    main.appendChild(renderPairing());
    return;
  }
  if (!state.data) {
    main.appendChild(el("p", { class: "empty-copy", text: "Loading…" }));
    return;
  }
  if (state.view === "today") main.appendChild(renderToday());
  else if (state.view === "team") main.appendChild(renderTeam());
  else main.appendChild(renderRoutines());
  startThinkingTick();

  const anyTakeover = Object.values(state.data.takeovers ?? {}).some((t) => t.active);
  document.getElementById("app-shell").classList.toggle("is-takeover", anyTakeover);
}

for (const btn of document.querySelectorAll("[data-view]")) {
  btn.addEventListener("click", () => setView(btn.dataset.view));
}

document.getElementById("rail-new-bot-btn")?.addEventListener("click", () => openBotModal(null));
document.getElementById("rail-search-btn")?.addEventListener("click", () => openSearchModal());
document.getElementById("rail-settings-btn")?.addEventListener("click", () => openSettingsModal("general"));
document.addEventListener("click", (ev) => {
  const menu = document.getElementById("context-menu");
  if (menu && !menu.hidden && !menu.contains(ev.target) && !ev.target.closest?.(".composer-plus-btn")) {
    closeContextMenu();
  }
});

const stageEl = document.querySelector(".stage");
if (stageEl) {
  stageEl.addEventListener("dragover", (ev) => {
    if (ev.dataTransfer?.types?.includes("Files")) {
      ev.preventDefault();
      stageEl.classList.add("is-dragover");
    }
  });
  stageEl.addEventListener("dragleave", (ev) => {
    if (ev.target === stageEl) stageEl.classList.remove("is-dragover");
  });
  stageEl.addEventListener("drop", (ev) => {
    stageEl.classList.remove("is-dragover");
    const files = ev.dataTransfer?.files;
    if (files && files.length > 0) {
      ev.preventDefault();
      void uploadFiles(files);
    }
  });
}

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    closeContextMenu();
    if (!document.getElementById("sheet-backdrop").hidden) closeModal();
    else if (state.detailsOpen) toggleDetailsPane(false);
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && (ev.key.toLowerCase() === "k" || ev.key.toLowerCase() === "p")) {
    ev.preventDefault();
    openSearchModal();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key === "/") {
    ev.preventDefault();
    openShortcutsModal();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key === ",") {
    ev.preventDefault();
    openSettingsModal();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === "i") {
    ev.preventDefault();
    if (state.view === "team") toggleDetailsPane();
  }
});

function stopRecognition() {
  if (state.voiceRecognition) {
    try {
      state.voiceRecognition.stop();
    } catch {
      /* ignore already stopped */
    }
    state.voiceRecognition = null;
  }
}

function stopVoiceMode() {
  stopRecognition();
  state.voiceOpen = false;
  state.voiceMuted = false;
  document.getElementById("voice-bar").hidden = true;
  document.getElementById("voice-mute-btn").textContent = "Mute";
}

function startBrowserDictation() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const statusEl = document.getElementById("voice-status");
  if (!SpeechRec) {
    statusEl.textContent = "Dictation unavailable in this browser — type below.";
    return;
  }
  stopRecognition();
  const rec = new SpeechRec();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || "en-US";
  rec.onresult = (ev) => {
    let text = "";
    for (let i = 0; i < ev.results.length; i += 1) text += ev.results[i][0].transcript;
    const input = document.querySelector(".composer-input");
    if (input) input.value = text.trim();
  };
  rec.onerror = () => {
    statusEl.textContent = "Mic blocked or unavailable — type below.";
  };
  rec.onend = () => {
    if (state.voiceOpen && !state.voiceMuted && state.voiceRecognition === rec) {
      statusEl.textContent = "Paused — tap Mute/Unmute to resume.";
    }
  };
  state.voiceRecognition = rec;
  try {
    rec.start();
    statusEl.textContent = "Listening (browser dictation)…";
  } catch {
    statusEl.textContent = "Could not start mic — type below.";
  }
}

async function startVoiceMode() {
  state.voiceOpen = true;
  state.voiceMuted = false;
  document.getElementById("voice-bar").hidden = false;
  document.getElementById("voice-mute-btn").textContent = "Mute";
  const statusEl = document.getElementById("voice-status");
  statusEl.textContent = "Starting voice…";
  try {
    const session = await apiJson("/api/voice/session", { method: "POST" });
    if (!state.voiceOpen) return;
    if (session.mode === "xai_realtime") {
      statusEl.textContent = "xAI session minted (tap-only approvals; WebRTC bridge pending).";
    } else {
      startBrowserDictation();
    }
  } catch (err) {
    if (state.voiceOpen) statusEl.textContent = err.message;
  }
}

document.getElementById("voice-close-btn").addEventListener("click", stopVoiceMode);
document.getElementById("voice-mute-btn").addEventListener("click", () => {
  state.voiceMuted = !state.voiceMuted;
  document.getElementById("voice-mute-btn").textContent = state.voiceMuted ? "Unmute" : "Mute";
  const statusEl = document.getElementById("voice-status");
  if (state.voiceMuted) {
    stopRecognition();
    statusEl.textContent = "Muted";
  } else {
    startBrowserDictation();
  }
});

async function refreshNotes() {
  try {
    const res = await apiJson("/api/notes");
    state.notes = res.notes ?? [];
    if (state.detailsOpen) renderDetailsPane();
  } catch {
    // non-fatal
  }
}

function openEditMemoryModal(bot, entry) {
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.add("modal--wide");
  const input = el("textarea", {
    class: "field-textarea",
    placeholder: "Short rule this bot should remember about you.",
  });
  input.value = entry.text;
  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: `Edit memory · ${bot.name}` }),
    el("form", {
      class: "form-stack",
      onSubmit: async (ev) => {
        ev.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        try {
          await apiJson(
            `/api/bots/${encodeURIComponent(bot.id)}/memory/${encodeURIComponent(entry.id)}`,
            { method: "PUT", body: JSON.stringify({ text, userConfirmed: true }) },
          );
          closeModal();
          showToast("Memory updated.");
          await refreshState();
        } catch (err) {
          showToast(err.message);
        }
      },
    }, [
      input,
      el("div", { class: "modal-actions modal-actions--split" }, [
        el("span", { class: "rail-meta", text: "Applies on next message" }),
        el("div", { class: "modal-actions-group" }, [
          el("button", { type: "button", class: "text-btn", text: "Cancel", onClick: closeModal }),
          el("button", { type: "submit", class: "action-btn", text: "Save" }),
        ]),
      ]),
    ]),
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
  input.focus();
}

async function openNoteModal(existingPath = null) {
  const backdrop = document.getElementById("sheet-backdrop");
  const sheet = document.getElementById("approval-sheet");
  sheet.classList.add("modal--wide");
  let initialBody = "";
  if (existingPath) {
    try {
      const res = await apiJson(`/api/notes/read?path=${encodeURIComponent(existingPath)}`);
      initialBody = res.note?.markdown ?? "";
    } catch (err) {
      showToast(err.message);
      return;
    }
  }
  const pathInput = el("input", {
    class: "field-input",
    type: "text",
    placeholder: "e.g. projects/ideas.md",
    readonly: existingPath ? "true" : false,
    value: existingPath ?? "",
  });
  const bodyInput = el("textarea", {
    class: "field-textarea",
    placeholder: "# Title\nWrite shared Markdown knowledge here…",
  });
  bodyInput.value = initialBody;
  sheet.replaceChildren(
    el("h2", { id: "sheet-title", class: "modal-title", text: existingPath ? existingPath : "New note" }),
    el("form", {
      class: "form-stack",
      onSubmit: async (ev) => {
        ev.preventDefault();
        let relPath = pathInput.value.trim();
        if (!relPath) {
          showToast("Enter a note filename (e.g. ideas.md).");
          return;
        }
        if (!relPath.toLowerCase().endsWith(".md")) relPath = `${relPath}.md`;
        try {
          await apiJson("/api/notes", {
            method: "POST",
            body: JSON.stringify({ path: relPath, markdown: bodyInput.value }),
          });
          closeModal();
          showToast("Note saved.");
          await refreshNotes();
        } catch (err) {
          showToast(err.message);
        }
      },
    }, [
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Path (.md inside .data/notes/)" }), pathInput]),
      el("label", { class: "field" }, [el("span", { class: "field-label", text: "Markdown" }), bodyInput]),
      el("div", { class: "modal-actions modal-actions--split" }, [
        el("span", { class: "rail-meta", text: "Obsidian-compatible · bots never delete notes" }),
        el("div", { class: "modal-actions-group" }, [
          el("button", { type: "button", class: "text-btn", text: "Cancel", onClick: closeModal }),
          el("button", { type: "submit", class: "action-btn", text: "Save" }),
        ]),
      ]),
    ]),
  );
  backdrop.hidden = false;
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) closeModal();
  };
  if (existingPath) bodyInput.focus();
  else pathInput.focus();
}

function connectEvents() {
  const es = new EventSource("/api/events");
  for (const name of [
    "mission.updated",
    "approval.updated",
    "question.updated",
    "card.appended",
    "timeline.appended",
    "takeover.updated",
    "workflow.started",
    "bot.updated",
    "routine.updated",
    "skill.updated",
    "note.updated",
  ]) {
    es.addEventListener(name, () => {
      if (name === "note.updated") refreshNotes().catch(() => {});
      else refreshState().catch(() => {});
    });
  }
}

refreshState()
  .then(() => {
    if (!state.needsPairing) {
      connectEvents();
      refreshNotes().catch(() => {});
    }
  })
  .catch((err) => showToast(`Could not load t3bot: ${err.message}`));
