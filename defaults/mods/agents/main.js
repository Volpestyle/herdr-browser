// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, focused, spaces, nextCommand, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PROJECT_COLORS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];

function alpha(color, aa) {
  if (typeof color !== "string" || !color.startsWith("#")) return color;
  const base = color.length === 9 ? color.slice(0, 7) : color;
  return base.length === 7 ? base + aa : color;
}

const isClankie = (w) => Boolean(w?.id?.startsWith("clankie-"));

function spaceLabel(w) {
  const name = w?.name ?? "";
  if (isClankie(w) && !w.named) {
    const project = w.id.slice("clankie-".length);
    if (project && (!name || /^wt-[a-z0-9-]+$/i.test(name) || name === w.id)) return project;
  }
  return name;
}

// Read-only mirror of spaces' color assignment so agent rows and space headers
// share the exact same color map without mutating shared storage here.
function resolveSpaceColors(list) {
  const raw = shared("space.colors");
  const stored = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const ids = new Set(list.map((p) => p?.id).filter(Boolean));
  const kept = Object.fromEntries(Object.entries(stored).filter(([id]) => ids.has(id)));
  for (const p of list) {
    if (!p?.id || kept[p.id] || p.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[p.id] = PROJECT_COLORS.reduce((best, c) => (uses(c) < uses(best) ? c : best));
  }
  return kept;
}

function spaceFill(w, t, colors) {
  if (!w) return null;
  const stored = colors?.[w.id];
  if (stored) return stored.startsWith("#") ? stored : (MARK[stored] ?? t[stored]);
  if (w.name === "~") return t.dim;
  return MARK[PROJECT_COLORS[0]] ?? t[PROJECT_COLORS[0]];
}

function spaceMark(w, fill, small = false) {
  if (!fill) return null;
  if (isClankie(w)) {
    const ring = small ? 9 : 11;
    const core = small ? 3 : 4;
    return h_flex()
      .size(ring)
      .flex_none()
      .rounded_full()
      .border(1.5)
      .border_color(fill)
      .items_center()
      .justify_center()
      .child(div().size(core).rounded_full().bg(fill));
  }
  return div().size(small ? 6 : 7).flex_none().rounded_full().bg(fill);
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function browserIcon(p, size, fallback) {
  const path = p?.icon || "mods/native-browser/browser.svg";
  if (p?.icon_tint === false) return image(path).w(size).h(size).flex_none();
  return svg(path).size(size).flex_none().text_color(p?.icon_color || fallback);
}

function browserSite(p) {
  const name = (p?.title ?? "").trim();
  if (name && name !== "native-browser" && name !== "Browser") return name;
  if (p?.url) {
    try {
      const u = new URL(p.url);
      if (u.host) return u.host.replace(/^www\./, "");
    } catch {}
  }
  return "Browser";
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    this.focus = cx?.focus_handle?.() ?? null;
    this.scroll = typeof ScrollHandle !== "undefined" ? ScrollHandle.new() : null;
    this.cursor = null;
    this.nav = [];
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    if (this.focus && typeof nextCommand === "function" && cx?.spawn) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "focus") {
            this.focus.focus();
            this.cursor = this.initialCursor();
            const item = this.nav.find((n) => n.key === this.cursor);
            if (item && this.scroll) this.scroll.scroll_to_item(item.rowIndex);
            cx.notify();
          }
        }
      });
    }
    cx.timer.every(30000, (cx) => cx.notify());
  }

  hasFocus() {
    return typeof focused === "function" && focused()?.block === "agents";
  }

  initialCursor() {
    const cur = typeof focused === "function" ? focused() : null;
    if (cur?.pane && this.nav.some((n) => n.key === `bh:${cur.pane}`)) return `bh:${cur.pane}`;
    const shown = cur?.agent;
    if (shown && this.nav.some((n) => n.key === `ag:${shown}`)) return `ag:${shown}`;
    return this.nav.find((n) => n.kind === "agent" || n.kind === "handoff")?.key ?? this.nav[0]?.key ?? null;
  }

  selectCursor(key, cx) {
    this.cursor = key;
    const item = this.nav.find((n) => n.key === key);
    if (item && this.scroll) this.scroll.scroll_to_item(item.rowIndex);
    cx.notify();
  }

  handleKey(e, cx) {
    const m = e.modifiers ?? {};
    if (m.control || m.platform || m.alt) return;
    const k = e.key;
    if (k === "escape") {
      cx.stop_propagation();
      run("focus.cycle", { direction: "pane" });
      return;
    }
    if (!this.nav.length) return;
    let idx = this.nav.findIndex((n) => n.key === this.cursor);
    if (idx < 0) {
      const init = this.initialCursor();
      idx = Math.max(0, this.nav.findIndex((n) => n.key === init));
    }
    const item = this.nav[idx];
    const activate = () => {
      if (item.kind === "agent") {
        run("pane.focus", { pane: item.agent.pane });
        run("focus.cycle", { direction: "pane" });
      } else if (item.kind === "handoff") {
        run("pane.focus", { pane: item.pane });
        run("focus.cycle", { direction: "pane" });
      } else if (item.kind === "sub") {
        if (this.listed?.has(item.sub.address)) {
          run("pane.focus", { terminal: item.sub.address });
          run("focus.cycle", { direction: "pane" });
        } else {
          this.peek(item.sub.address);
        }
      }
    };
    if (k === "j" || k === "down") {
      cx.stop_propagation();
      this.selectCursor(this.nav[Math.min(this.nav.length - 1, idx + 1)].key, cx);
    } else if (k === "k" || k === "up") {
      cx.stop_propagation();
      this.selectCursor(this.nav[Math.max(0, idx - 1)].key, cx);
    } else if (k === "g") {
      cx.stop_propagation();
      const target = m.shift ? this.nav[this.nav.length - 1] : this.nav[0];
      this.selectCursor(target.key, cx);
    } else if (k === "l" || k === "right") {
      cx.stop_propagation();
      if (item.kind === "group") {
        if (this.folded.has(item.groupId)) {
          this.folded.delete(item.groupId);
          cx.notify();
        } else if (this.nav[idx + 1]?.groupId === item.groupId) {
          this.selectCursor(this.nav[idx + 1].key, cx);
        }
      } else if (item.kind === "agent" && item.subs > 0) {
        if (this.folded.has(item.agent.address)) {
          this.folded.delete(item.agent.address);
          cx.notify();
        } else if (this.nav[idx + 1]?.parent === item.agent.address) {
          this.selectCursor(this.nav[idx + 1].key, cx);
        }
      } else {
        activate();
      }
    } else if (k === "h" || k === "left") {
      cx.stop_propagation();
      if (item.kind === "sub" && item.parent) {
        this.selectCursor(`ag:${item.parent}`, cx);
      } else if (item.kind === "agent") {
        if (item.subs > 0 && !this.folded.has(item.agent.address)) {
          this.folded.add(item.agent.address);
          cx.notify();
        } else if (item.groupId && this.nav.some((n) => n.key === `grp:${item.groupId}`)) {
          this.selectCursor(`grp:${item.groupId}`, cx);
        }
      } else if (item.kind === "handoff") {
        if (item.groupId && this.nav.some((n) => n.key === `grp:${item.groupId}`)) {
          this.selectCursor(`grp:${item.groupId}`, cx);
        }
      } else if (item.kind === "group" && !this.folded.has(item.groupId)) {
        this.folded.add(item.groupId);
        cx.notify();
      }
    } else if (k === " " || k === "space") {
      cx.stop_propagation();
      if (item.kind === "group") {
        this.folded.has(item.groupId) ? this.folded.delete(item.groupId) : this.folded.add(item.groupId);
        cx.notify();
      } else if (item.kind === "agent" && item.subs > 0) {
        this.folded.has(item.agent.address) ? this.folded.delete(item.agent.address) : this.folded.add(item.agent.address);
        cx.notify();
      }
    } else if (k === "enter") {
      cx.stop_propagation();
      if (item.kind === "group") {
        this.folded.has(item.groupId) ? this.folded.delete(item.groupId) : this.folded.add(item.groupId);
        cx.notify();
      } else {
        activate();
      }
    } else if (k === "p" && item.kind === "agent") {
      cx.stop_propagation();
      run("terminal.pin", { terminal: item.agent.address, pinned: !item.agent.pinned });
    }
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact, accent) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    const cur = this.hasFocus() && this.cursor === `sub:${k.address}`;
    return h_flex()
      .id(`sub-${k.address}`)
      .relative()
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .border_1()
      .border_color(cur ? t.accent : on ? t.input : "#00000000")
      .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
      .when(!cur && on, (el) => el.bg(t.selected).child(div().absolute().left(2).w(2).h(12).rounded_full().bg(accent ?? t.foreground)))
      .when(!cur && !on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).when(on, (el) => el.font_weight(500)).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      const accent = spaceFill(spaceById.get(a.space), t, spColors) ?? t.foreground;
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority, accent))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane and space snapshots once: every host read copies the whole list into JS.
    const allPanes = panes();
    const leads = leadPanes(allPanes);
    const browserHandoffs = allPanes
      .filter((p) => p?.mod === "native-browser" && p.handoff?.message)
      .sort((x, y) => {
        const tx = Date.parse(x.handoff.requested_at ?? "") || 0;
        const ty = Date.parse(y.handoff.requested_at ?? "") || 0;
        return ty - tx || String(x.pane).localeCompare(String(y.pane));
      });
    const spaceList = spaces();
    const spaceById = new Map(spaceList.filter(s => s?.id).map(s => [s.id, s]));
    const spColors = resolveSpaceColors(spaceList);
    const spaceNameOf = (a) => {
      const sp = spaceById.get(a.space);
      return (sp ? spaceLabel(sp) : "") || a.space_name || "";
    };
    const handoffRow = (b) => {
      const sp = spaceById.get(b.space);
      const spName = (sp ? spaceLabel(sp) : "") || b.space_name || "";
      const spFill = spaceFill(sp, t, spColors);
      const site = browserSite(b);
      const msg = b.handoff.message;
      const at = Date.parse(b.handoff.requested_at ?? "");
      const when = Number.isFinite(at) ? at : 0;
      const tip = [spName, b.handoff.caller_label || b.handoff.caller, site, msg].filter(Boolean).join(" · ");
      if (collapsed) {
        return h_flex()
          .id(`bh-${b.pane}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .tooltip(tip)
          .when(b.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: b.pane }))
          .when(Boolean(spFill), (el) => el.child(div().size(5).flex_none().rounded_full().bg(spFill)))
          .child(h_flex().flex_1().min_w(0).justify_end().child(browserIcon(b, 13, t.muted)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, { status: "blocked" }, true)));
      }
      const dot = byPriority ? spaceMark(sp, spFill, true) : null;
      const cur = this.hasFocus() && this.cursor === `bh:${b.pane}`;
      return h_flex()
        .id(`bh-${b.pane}`)
        .relative()
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .tooltip(tip)
        .border_1()
        .border_color(cur ? t.accent : b.focused ? t.input : "#00000000")
        .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
        .when(!cur && b.focused, (el) => el.bg(t.selected).child(div().absolute().left(2).w(2).h(14).rounded_full().bg(spFill ?? t.blocked)))
        .when(!cur && !b.focused, (el) => el.hover((s) => s.bg(t.hover)))
        .cursor_pointer()
        .on_click(() => run("pane.focus", { pane: b.pane }))
        .child(browserIcon(b, 15, t.foreground))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .when(Boolean(dot), (el) => el.child(dot))
          .child(div().min_w(0).max_w(110).truncate().text_color(t.foreground).child(site))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`\u00b7 ${msg}`)))
        .when(Boolean(when), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(Math.max(0, now - when)))))
        .child(this.status(t, { status: "blocked" }, byPriority));
    };
    const tabs = new Map(spaceList.flatMap(s => s.tabs ?? []).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${spaceNameOf(a)}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${spaceNameOf(a)}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      const sp = spaceById.get(a.space);
      const spName = spaceNameOf(a);
      const spFill = spaceFill(sp, t, spColors);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        const tip = [spName, more || a.program?.name, a.status].filter(Boolean).join(" · ");
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .tooltip(tip)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .when(Boolean(spFill), (el) => el.child(div().size(5).flex_none().rounded_full().bg(spFill)))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? spName || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const dot = full ? spaceMark(sp, spFill, true) : null;
      const cur = this.hasFocus() && this.cursor === `ag:${a.address}`;
      return h_flex()
        .id(`ag-${a.address}`)
        .relative()
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .border_1()
        .border_color(cur ? t.accent : a.focused ? t.input : "#00000000")
        .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
        .when(!cur && a.focused, (el) => el.bg(t.selected).child(div().absolute().left(2).w(2).h(14).rounded_full().bg(spFill ?? t.foreground)))
        .when(!cur && !a.focused, (el) => el.hover((s) => s.bg(t.hover)))
        .cursor_pointer()
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .when(Boolean(dot), (el) => el.child(dot))
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, space: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : spaceNameOf(a), status: byPriority ? SECTION_STATUS[r] : null, space: byPriority ? null : (spaceById.get(a.space) ?? null), members: [a] });
    }
    if (browserHandoffs.length) {
      if (byPriority) {
        let needsYou = groups.find((g) => g.id === "sec-4");
        if (!needsYou) {
          needsYou = { id: "sec-4", label: SECTION[4], status: SECTION_STATUS[4], space: null, members: [] };
          const insertAt = groups[0]?.id === "pinned" ? 1 : 0;
          groups.splice(insertAt, 0, needsYou);
        }
        needsYou.members = [
          ...browserHandoffs.map((b) => ({ _handoff: b, status: "blocked" })),
          ...needsYou.members,
        ];
      } else {
        for (const b of browserHandoffs) {
          const id = `sp-${b.space ?? ""}`;
          let group = groups.find((g) => g.id === id);
          if (!group) {
            const sp = spaceById.get(b.space) ?? null;
            group = { id, label: (sp ? spaceLabel(sp) : "") || b.space_name || "Browser", status: null, space: sp, members: [] };
            groups.unshift(group);
          }
          group.members.unshift({ _handoff: b, status: "blocked" });
        }
      }
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      const dot = g.space ? spaceMark(g.space, spaceFill(g.space, t, spColors)) : null;
      const cur = this.hasFocus() && this.cursor === `grp:${g.id}`;
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(cur ? t.accent : "#00000000")
        .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .when(Boolean(dot), (el) => el.child(dot))
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const nav = [];
    const rows = [];
    if (collapsed) {
      for (const b of browserHandoffs) {
        nav.push({ key: `bh:${b.pane}`, kind: "handoff", pane: b.pane, groupId: null, rowIndex: rows.length });
        rows.push(handoffRow(b));
      }
      list.forEach((a, i) => {
        nav.push({ key: `ag:${a.address}`, kind: "agent", agent: a, subs: 0, groupId: null, rowIndex: rows.length });
        rows.push(...withKids(a, i));
      });
    } else {
      for (const g of groups) {
        nav.push({ key: `grp:${g.id}`, kind: "group", groupId: g.id, rowIndex: rows.length });
        rows.push(header(g));
        if (!this.folded.has(g.id)) {
          g.members.forEach((a, i) => {
            if (a._handoff) {
              const b = a._handoff;
              nav.push({ key: `bh:${b.pane}`, kind: "handoff", pane: b.pane, groupId: g.id, rowIndex: rows.length });
              rows.push(handoffRow(b));
              return;
            }
            const subs = this.tree(all, a.address);
            nav.push({ key: `ag:${a.address}`, kind: "agent", agent: a, subs: subs.length, groupId: g.id, rowIndex: rows.length });
            rows.push(row(a, i, subs));
            if (!this.folded.has(a.address)) {
              const accent = spaceFill(spaceById.get(a.space), t, spColors) ?? t.foreground;
              for (const s of subs) {
                nav.push({ key: `sub:${s.t.address}`, kind: "sub", sub: s.t, parent: a.address, groupId: g.id, rowIndex: rows.length });
                rows.push(this.subRow(t, s, shown, byPriority, accent));
              }
            }
          });
        }
      }
    }
    this.nav = nav;
    const hasFocus = this.hasFocus();

    return v_flex()
      .relative()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .when(Boolean(this.focus), (el) => el.track_focus(this.focus))
      .on_key_down((e, cx) => this.handleKey(e, cx))
      .when(hasFocus, (el) => el.child(div().absolute().left(0).top(0).bottom(0).w(2).bg(t.accent)))
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().when(hasFocus, (d) => d.font_semibold()).text_color(hasFocus ? t.accent : t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && browserHandoffs.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").when(Boolean(this.scroll), (el) => el.track_scroll(this.scroll)).children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
