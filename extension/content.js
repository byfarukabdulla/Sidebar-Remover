/* Sidebar Remover — content script (isolated world). High-performance, zero layout-thrashing. */
(() => {
  if (window.__sidebarRemoverLoaded) return;
  window.__sidebarRemoverLoaded = true;

  // Sidebar removal operates on the top-level window context.
  if (window !== window.top) return;

  const HIDDEN_ATTR = "data-sbr-hidden";
  const STYLE_ID = "sbr-style";
  const THRESHOLD = 3;
  const DEFAULTS = {
    globalEnabled: false,
    sitePreferences: {},
    allowlist: [],
    blocklist: [],
    hideScrollbars: true,
    scrollAllowlist: [],
    scrollBlocklist: []
  };
  const host = location.hostname ? location.hostname.replace(/^www\./, "") : (location.protocol === "file:" ? "Local File" : "");

  const NAME_RE = /sidebar|side-bar|sidenav|side-nav|sidepanel|side-panel|side-menu|leftnav|rightnav|left-nav|right-nav|leftcol|rightcol|left-rail|right-rail|\brail\b|drawer|offcanvas|aside/i;

  let enabled = false;
  let paused = false;
  const hidden = new Set();
  let evaluated = new WeakSet();
  const reclaimed = new Map();
  let observer = null;
  let pending = new Set();
  let scheduled = false;
  let lastUrl = location.href;
  let scrollbarsActive = true;

  const SHADOW_STYLE_ATTR = "data-sbr-shadow-style";
  const SHADOW_CSS = `
    :host, *, *::before, *::after {
      scrollbar-width: none !important;
      scrollbar-color: transparent transparent !important;
      -ms-overflow-style: none !important;
    }
    ::-webkit-scrollbar, *::-webkit-scrollbar,
    ::-webkit-scrollbar:horizontal, *::-webkit-scrollbar:horizontal,
    ::-webkit-scrollbar:vertical, *::-webkit-scrollbar:vertical,
    ::-webkit-scrollbar-thumb, *::-webkit-scrollbar-thumb,
    ::-webkit-scrollbar-track, *::-webkit-scrollbar-track,
    ::-webkit-scrollbar-corner, *::-webkit-scrollbar-corner {
      display: none !important;
      width: 0px !important;
      height: 0px !important;
      background: transparent !important;
      opacity: 0 !important;
      visibility: hidden !important;
    }
  `;

  function applyShadowToRoot(sr, on) {
    if (!sr) return;
    const existing = sr.querySelector(`style[${SHADOW_STYLE_ATTR}]`);
    if (on) {
      if (!existing) {
        const st = document.createElement("style");
        st.setAttribute(SHADOW_STYLE_ATTR, "1");
        st.textContent = SHADOW_CSS;
        sr.appendChild(st);
      }
      sr.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) applyShadowToRoot(el.shadowRoot, true);
      });
    } else if (existing) {
      existing.remove();
      sr.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) applyShadowToRoot(el.shadowRoot, false);
      });
    }
  }

  function syncShadowScrollbars(on, root = document.documentElement) {
    if (!root) return;
    if (root.shadowRoot) applyShadowToRoot(root.shadowRoot, on);
    if (root.querySelectorAll) {
      root.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) applyShadowToRoot(el.shadowRoot, on);
      });
    }
  }

  // ---------- scrollbar control ----------
  function setScrollbars(on) {
    scrollbarsActive = on;
    const root = document.documentElement;
    if (!root) return;
    if (on) {
      root.classList.remove("sbr-show-scrollbars");
    } else {
      root.classList.add("sbr-show-scrollbars");
    }
    syncShadowScrollbars(on);
  }

  // Synchronous initial scrollbar suppression
  setScrollbars(true);

  // ---------- settings ----------
  function computeEnabled(s) {
    if (host && s.sitePreferences && s.sitePreferences[host] && s.sitePreferences[host].sidebar !== undefined) {
      return !!s.sitePreferences[host].sidebar;
    }
    if ((s.blocklist || []).includes(host)) return false;
    if ((s.allowlist || []).includes(host)) return true;
    return !!s.globalEnabled;
  }

  function computeScrollbars(s) {
    if (host && s.sitePreferences && s.sitePreferences[host] && s.sitePreferences[host].scrollbars !== undefined) {
      return !!s.sitePreferences[host].scrollbars;
    }
    const block = s.scrollBlocklist || [];
    const allow = s.scrollAllowlist || [];
    if (block.includes(host)) return false;
    if (allow.includes(host)) return true;
    return s.hideScrollbars !== false;
  }

  async function loadSettings() {
    try {
      const s = await chrome.storage.local.get(DEFAULTS);
      return { ...DEFAULTS, ...s };
    } catch {
      return DEFAULTS;
    }
  }

  // ---------- style injection ----------
  function ensureStyle() {
    let st = document.getElementById(STYLE_ID);
    if (!st) {
      st = document.createElement("style");
      st.id = STYLE_ID;
      const parent = document.head || document.documentElement;
      if (parent) parent.appendChild(st);
    }
    st.textContent = `
      [${HIDDEN_ATTR}] {
        display: none !important;
        width: 0 !important;
        max-width: 0 !important;
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
      }
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2),
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) body,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) :root,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::before,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::after {
        scrollbar-width: none !important;
        scrollbar-color: transparent transparent !important;
        -ms-overflow-style: none !important;
      }
      /* Prevent horizontal scrollbars on top or bottom of viewport */
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2),
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) body {
        overflow-x: clip !important;
      }
      /* WebKit & Blink Scrollbars (root + descendants, both vertical & horizontal) */
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar:vertical,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar:vertical,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar:vertical,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-thumb,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-thumb,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-thumb,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-thumb:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-thumb:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-thumb:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-thumb:vertical,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-thumb:vertical,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-thumb:vertical,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-track,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-track,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-track,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-track:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-track:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-track:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-track-piece,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-track-piece,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-track-piece,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-track-piece:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-track-piece:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-track-piece:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-button,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-button,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-button,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-button:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-button:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-button:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-corner,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-corner,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-corner,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2)::-webkit-scrollbar-corner:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) ::-webkit-scrollbar-corner:horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) *::-webkit-scrollbar-corner:horizontal {
        display: none !important;
        width: 0px !important;
        height: 0px !important;
        min-width: 0px !important;
        min-height: 0px !important;
        max-width: 0px !important;
        max-height: 0px !important;
        line-height: 0px !important;
        background: transparent !important;
        background-color: transparent !important;
        color: transparent !important;
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
        border: none !important;
        box-shadow: none !important;
      }
      /* Custom JS horizontal & vertical scrollbar plugins and third-party progress bars */
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .simplebar-track,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .simplebar-scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .simplebar-horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .simplebar-track.simplebar-horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .ps__rail-y,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .ps__rail-x,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .ps__thumb-y,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .ps__thumb-x,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .os-scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .os-scrollbar-track,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .os-scrollbar-handle,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .os-scrollbar-horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .mCSB_scrollTools,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .mCSB_dragger,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .mCSB_scrollTools_horizontal,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .nano-pane,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .nano-slider,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [data-radix-scroll-area-scrollbar],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [data-radix-scroll-area-thumb],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .monaco-scrollable-element > .scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .CodeMirror-vscrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .CodeMirror-hscrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .CodeMirror-scrollbar-filler,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .ace_scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .el-scrollbar__bar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .n-scrollbar-rail,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .rc-virtual-list-scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .q-scrollarea__thumb,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .ag-body-horizontal-scroll,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .ag-body-vertical-scroll,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [role="scrollbar"],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [class*="scrollbar-track"],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [class*="scrollbar-thumb"],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [class*="scrollbar-horizontal"],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [class*="horizontal-scrollbar"],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [class*="scroll-horizontal"],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [class*="horizontal-scroll"],
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) [class*="custom-scrollbar"]::-webkit-scrollbar,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) body > [class*="scroll-progress"]:not([id^="sbr-"]),
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) body > [class*="reading-progress"]:not([id^="sbr-"]),
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) body > [id*="scroll-progress"]:not([id^="sbr-"]),
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) body > [id*="reading-progress"]:not([id^="sbr-"]),
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) #nprogress,
      html:not(.sbr-show-scrollbars):not(#_sbr1):not(#_sbr2) .pace-progress {
        display: none !important;
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
        width: 0 !important;
        height: 0 !important;
        min-height: 0 !important;
        max-height: 0 !important;
      }
    `;
  }

  ensureStyle();

  // ---------- detection heuristics ----------
  function nameOf(el) {
    const cls = typeof el.className === "string" ? el.className : el.getAttribute("class") || "";
    return `${el.id || ""} ${cls} ${el.getAttribute("data-testid") || ""}`;
  }

  function labelOf(el) {
    return `${el.getAttribute("aria-label") || ""} ${el.getAttribute("aria-labelledby") || ""}`;
  }

  function isProtected(el, rect) {
    if (el === document.body || el === document.documentElement) return true;
    if (el.id && el.id.startsWith("sbr-")) return true;
    const tag = el.tagName;
    if (tag === "MAIN" || tag === "BODY" || tag === "HTML") return true;
    const role = el.getAttribute("role");
    if (role === "main" || role === "dialog" || role === "alertdialog") return true;
    if (el.getAttribute("aria-modal") === "true") return true;

    // Never hide the main content container
    if (el.querySelector("main, [role=main]")) return true;

    // Element occupies majority of page width (it is the main reading area)
    const vw = window.innerWidth;
    if (rect.width > vw * 0.55) return true;

    // Never hide center content that is not on the left or right edges
    const isAtEdge = rect.left <= vw * 0.35 || rect.right >= vw * 0.65;
    if (!isAtEdge) return true;

    return false;
  }

  function scoreElement(el) {
    if (!(el instanceof HTMLElement) || evaluated.has(el) || el.hasAttribute(HIDDEN_ATTR)) return -1;
    if (el.id && el.id.startsWith("sbr-")) return -1;

    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (rect.width < 35 || rect.height < 60) return -1;
    if (vw < 640) return -1;

    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return -1;
    evaluated.add(el);

    // Geometry: narrow icon rails up to wide documentation sidebars
    const widthOk = rect.width >= 35 && rect.width <= Math.min(680, vw * 0.48);
    const visibleHeight = Math.min(rect.bottom, vh) - Math.max(rect.top, 0);
    const tall = rect.height >= vh * 0.30 || visibleHeight >= vh * 0.35;
    const onLeft = rect.left <= vw * 0.35;
    const onRight = rect.right >= vw * 0.65;
    if (!widthOk || !tall || !(onLeft || onRight)) return -1;
    if (rect.right <= 0 || rect.left >= vw) return -1;

    if (isProtected(el, rect)) return -1;

    const tag0 = el.tagName;
    const role0 = el.getAttribute("role");
    const named = NAME_RE.test(nameOf(el));
    const semantic = tag0 === "ASIDE" || role0 === "complementary" || tag0 === "NAV" || role0 === "navigation";

    // Sibling layout check (also detects secondary/inner sidebars with obfuscated CSS classes)
    let hasWiderSibling = false;
    const parent = el.parentElement;
    if (parent) {
      for (const sib of parent.children) {
        if (sib === el || !(sib instanceof HTMLElement) || sib.hasAttribute(HIDDEN_ATTR)) continue;
        const r = sib.getBoundingClientRect();
        if (r.width >= rect.width * 1.3 && r.height >= vh * 0.3) {
          const horizontallySeparate = r.left >= rect.right - 10 || r.right <= rect.left + 10;
          if (horizontallySeparate) { hasWiderSibling = true; break; }
        }
      }
    }

    const navItemCount = (!named && !semantic && hasWiderSibling)
      ? el.querySelectorAll("a, button, [role=link], [role=menuitem], [role=treeitem], [role=tab]").length
      : 0;
    const structuralSidebar = hasWiderSibling && rect.width >= 36 && rect.width <= 420 && rect.height >= vh * 0.5 && navItemCount >= 3;

    if (!named && !semantic && !structuralSidebar) return -1;

    let score = 0;
    if (tag0 === "ASIDE") score += 3;
    if (role0 === "complementary") score += 3;
    if (tag0 === "NAV" || role0 === "navigation") score += 2;
    if (named) score += 3;
    if (structuralSidebar) score += 2;
    if (/sidebar|navigation|menu|rail|settings/i.test(labelOf(el))) score += 2;
    if (cs.position === "fixed" || cs.position === "sticky") score += 2;
    if (rect.height >= vh * 0.65) score += 1;
    if (onLeft && rect.left <= 25) score += 1;
    if (onRight && rect.right >= vw - 25) score += 1;
    if (hasWiderSibling) score += 2;

    return score;
  }

  function candidatesIn(root) {
    const out = new Set();
    const sel = "aside, nav, [role=complementary], [role=navigation], [id*='side' i], [class*='side' i], [class*='drawer' i], [class*='rail' i], [class*='nav' i], [class*='menu' i]";
    if (root instanceof HTMLElement && root.matches(sel)) out.add(root);
    if (root.querySelectorAll) {
      root.querySelectorAll(sel).forEach((e) => out.add(e));
      // Also inspect siblings of main/[role=main] so obfuscated-class secondary sidebars are evaluated
      root.querySelectorAll("main, [role=main]").forEach((m) => {
        const p = m.parentElement;
        if (p) {
          for (const ch of p.children) {
            if (ch instanceof HTMLElement && ch !== m) out.add(ch);
          }
        }
      });
    }
    return out;
  }

  function pickHighConfidence(cands) {
    const scored = [];
    for (const el of cands) {
      const s = scoreElement(el);
      if (s >= THRESHOLD) scored.push({ el, s });
    }
    scored.sort((a, b) => b.s - a.s);
    const chosen = [];
    for (const { el } of scored) {
      if (chosen.some((c) => c.contains(el) || el.contains(c))) continue;
      if ([...hidden].some((h) => h.contains(el))) continue;
      chosen.push(el);
    }
    return chosen;
  }

  // ---------- hide / space reclamation ----------
  function saveInline(el, props) {
    if (!reclaimed.has(el)) {
      const orig = {};
      props.forEach((p) => { orig[p] = [el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]; });
      reclaimed.set(el, orig);
    }
  }

  function reclaimSpace(sidebar, rect, wasFixed) {
    const w = rect.width;
    const onLeft = rect.left < window.innerWidth / 2;
    const side = onLeft ? "left" : "right";

    if (document.body) {
      const targets = [document.body, ...document.body.children, ...document.querySelectorAll("main, [role=main], #main, .main, #content, .content")];
      for (const t of targets) {
        if (!(t instanceof HTMLElement) || t === sidebar || t.hasAttribute(HIDDEN_ATTR)) continue;
        const cs = getComputedStyle(t);
        for (const kind of ["margin", "padding"]) {
          const prop = `${kind}-${side}`;
          const v = parseFloat(cs[`${kind}${onLeft ? "Left" : "Right"}`]);
          if (v > 0 && Math.abs(v - w) <= Math.max(35, w * 0.25)) {
            saveInline(t, [prop]);
            t.style.setProperty(prop, "0px", "important");
          }
        }
      }
    }

    const parent = sidebar.parentElement;
    if (parent) {
      const pcs = getComputedStyle(parent);
      if (pcs.display.includes("grid")) {
        const visible = [...parent.children].filter((c) => c instanceof HTMLElement && !c.hasAttribute(HIDDEN_ATTR) && getComputedStyle(c).display !== "none");
        saveInline(parent, ["grid-template-columns", "grid-template-areas"]);
        parent.style.setProperty("grid-template-columns", visible.length <= 1 ? "1fr" : `repeat(${visible.length}, 1fr)`, "important");
        parent.style.setProperty("grid-template-areas", "none", "important");
      }
    }
  }

  function hide(el) {
    const rect = el.getBoundingClientRect();
    const pos = getComputedStyle(el).position;
    el.setAttribute(HIDDEN_ATTR, "1");
    hidden.add(el);
    reclaimSpace(el, rect, pos === "fixed" || pos === "sticky");
  }

  function restoreAll() {
    // 1. Remove hidden attribute and inline display from all elements in DOM
    document.querySelectorAll(`[${HIDDEN_ATTR}]`).forEach((el) => {
      el.removeAttribute(HIDDEN_ATTR);
      el.style.removeProperty("display");
    });
    hidden.clear();

    // 2. Restore all margins/paddings
    reclaimed.forEach((orig, el) => {
      for (const [p, [v, pr]] of Object.entries(orig)) {
        if (v) el.style.setProperty(p, v, pr); else el.style.removeProperty(p);
      }
    });
    reclaimed.clear();
  }

  // ---------- scanning & observation ----------
  function scan(roots) {
    if (!enabled || paused || !document.body) return;
    try {
      if (scrollbarsActive) roots.forEach((r) => { if (r && r.isConnected) syncShadowScrollbars(true, r); });
      const cands = new Set();
      roots.forEach((r) => { if (r && r.isConnected) candidatesIn(r).forEach((c) => cands.add(c)); });
      const chosen = pickHighConfidence(cands);
      if (chosen.length) {
        observer && observer.disconnect();
        chosen.forEach(hide);
        observe();
      }
    } catch (e) {
      console.debug("[Sidebar Remover] scan error:", e);
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      const roots = [...pending];
      pending.clear();
      scan(roots);
    };
    if ("requestIdleCallback" in window) {
      requestIdleCallback(run, { timeout: 350 });
    } else {
      requestAnimationFrame(run);
    }
  }

  function observe() {
    if (!enabled || paused) return;
    if (!observer) {
      observer = new MutationObserver((muts) => {
        let any = false;
        for (const m of muts) {
          if (m.target instanceof HTMLElement && m.target !== document.body && m.target !== document.documentElement && !m.target.hasAttribute(HIDDEN_ATTR)) {
            evaluated.delete(m.target);
            pending.add(m.target);
          }
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && n.id !== STYLE_ID && !n.hasAttribute(HIDDEN_ATTR)) {
              pending.add(n);
              any = true;
            }
          }
        }
        if (any) {
          if (pending.size > 150 && document.body) {
            pending = new Set([document.body]);
          }
          schedule();
        }
      });
    }
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  function fullRescan() {
    pending.clear();
    if (document.body) scan([document.body]);
  }

  function resetEvaluated() {
    evaluated = new WeakSet();
  }

  let rescanTimers = [];
  function clearRescanTimers() {
    rescanTimers.forEach(clearTimeout);
    rescanTimers = [];
  }
  function scheduleDelayedRescans() {
    clearRescanTimers();
    for (const ms of [300, 1000, 2500]) {
      rescanTimers.push(setTimeout(() => {
        if (enabled && !paused) {
          resetEvaluated();
          fullRescan();
        }
      }, ms));
    }
  }

  // ---------- lifecycle & message routing ----------
  async function apply() {
    const s = await loadSettings();
    const next = computeEnabled(s);
    setScrollbars(computeScrollbars(s));

    if (next === enabled) return;
    enabled = next;
    if (enabled) {
      paused = false;
      ensureStyle();
      resetEvaluated();
      fullRescan();
      observe();
      scheduleDelayedRescans();
    } else {
      paused = true;
      clearRescanTimers();
      observer && observer.disconnect();
      restoreAll();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") apply();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "sbr:quick_toggle") {
      if (msg.target === "scrollbars") {
        setScrollbars(!!msg.value);
      } else if (msg.target === "sidebar") {
        enabled = !!msg.value;
        if (enabled) {
          paused = false;
          ensureStyle();
          resetEvaluated();
          fullRescan();
          observe();
        } else {
          paused = true;
          observer && observer.disconnect();
          restoreAll();
        }
      }
      reply && reply({ ok: true });
      return true;
    } else if (msg.type === "sbr:sync_settings") {
      apply();
      reply && reply({ ok: true });
      return true;
    } else if (msg.type === "sbr:status") {
      reply({ enabled, paused, hiddenCount: hidden.size, host });
      return true;
    } else if (msg.type === "sbr:restore") {
      paused = true;
      observer && observer.disconnect();
      restoreAll();
      reply({ ok: true, hiddenCount: 0 });
      return true;
    } else if (msg.type === "sbr:rescan") {
      paused = false;
      if (enabled) {
        ensureStyle();
        resetEvaluated();
        fullRescan();
        observe();
      }
      reply && reply({ ok: true, hiddenCount: hidden.size });
      return true;
    }
  });

  const handleNav = () => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    requestAnimationFrame(() => {
      if (scrollbarsActive) syncShadowScrollbars(true);
      resetEvaluated();
      fullRescan();
    });
  };

  window.addEventListener("popstate", handleNav, { passive: true });
  window.addEventListener("hashchange", handleNav, { passive: true });

  try {
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    if (origPush) {
      history.pushState = function(...args) {
        const res = origPush.apply(this, args);
        handleNav();
        return res;
      };
    }
    if (origReplace) {
      history.replaceState = function(...args) {
        const res = origReplace.apply(this, args);
        handleNav();
        return res;
      };
    }
  } catch {}

  // Run initial scan
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      apply();
    }, { once: true });
  } else {
    apply();
  }
  window.addEventListener("load", () => {
    if (scrollbarsActive) syncShadowScrollbars(true);
    if (enabled && !paused) {
      resetEvaluated();
      fullRescan();
    }
  }, { once: true });
})();
