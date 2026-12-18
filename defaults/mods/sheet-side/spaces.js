// Workspace spaces adapted from Herdr's shipped spaces mod. Worktrees sit under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Its chevron opens it
// to list its tabs with each one's agent/browser state. Click to switch, right-click for its menu,
// drag to reorder.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, exec, hc, shared, setShared, watchFolder, window, checking, layoutOptions } from "herdr";

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
export function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

function spaceLocations(sp, ps) {
  const spaceByTab = new Map();
  const cwdBySpace = new Map();
  for (const s of sp) for (const tab of s.tabs ?? []) spaceByTab.set(tab.id, s.id);
  // Pane order decides the first live folder, even for a space with multiple tabs.
  for (const pane of ps) {
    const id = spaceByTab.get(pane.tab);
    if (id && pane.cwd && !cwdBySpace.has(id)) cwdBySpace.set(id, pane.cwd);
  }
  const locations = sp.map(s => {
    const machine = s.machine ?? null;
    const cwd = cwdBySpace.get(s.id) ?? s.folder;
    return { machine, cwd, key: JSON.stringify([machine, cwd]) };
  });
  return { spaceByTab, locations };
}
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

export const PALETTE = [
  ["ansi6", "Cyan"], ["ansi3", "Yellow"], ["ansi4", "Blue"],
  ["ansi5", "Magenta"], ["ansi2", "Green"], ["ansi1", "Red"],
];
export const DEFAULT_COLOR = PALETTE[0][0];
// A colored square with the space's first letter, or its leading emoji. Theme colors can be
// too pale under a letter, so color names map to one strong color per hue, light and dark alike.
const STRONG = { ansi6: "#1b8a7e", ansi3: "#c8653a", ansi4: "#3f74d9", ansi5: "#7461e0", ansi2: "#2f8f55", ansi1: "#c24f84" };
const lettersOn = () => layoutOptions().space_marks === "letter";
// The color a space shows: the swatches in its menu use the same one.
export const markFill = (t, color) => lettersOn() && STRONG[color ?? DEFAULT_COLOR] || colorFill(t, color);
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const letterMark = (name, fill, size, text) => h_flex().size(size).flex_none().rounded(5).bg(fill)
  .items_center().justify_center().text_size(text).font_bold()
  // White on the strong colors; on a custom color, whichever of white or near-black reads better.
  .text_color(/^#[0-9a-f]{6}$/i.test(fill) && !Object.values(STRONG).includes(fill) && luminance(fill) > 0.18 ? "#1b1b1b" : "#ffffff")
  .child(EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?"));

const colorFill = (t, color) => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
  ? color : t[color ?? DEFAULT_COLOR] ?? t[DEFAULT_COLOR];

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

function alpha(color, aa) {
  if (typeof color !== "string" || !color.startsWith("#")) return color;
  const raw = color.length === 9 ? color.slice(0, 7) : color;
  return raw.length === 7 ? raw + aa : color;
}

const isClankie = (w) => Boolean(w?.id?.startsWith("clankie-"));

// Clankie spaces carry id "clankie-<project>"; when unnamed and auto-named from
// a worker worktree ("wt-nora-89605b"), show the clean project name instead.
export function spaceLabel(w) {
  const name = w?.name ?? "";
  if (isClankie(w) && !w.named) {
    const project = w.id.slice("clankie-".length);
    if (project && (!name || /^wt-[a-z0-9-]+$/i.test(name) || name === w.id)) return project;
  }
  return name;
}

function clankieMark(fill, { active = false, compact = false } = {}) {
  const ring = compact ? 14 : 13;
  return h_flex()
    .size(ring)
    .flex_none()
    .rounded_full()
    .border(1.5)
    .border_color(fill)
    .when(active, (el) => el.bg(alpha(fill, "2b")))
    .items_center()
    .justify_center()
    .child(div().size(5).rounded_full().bg(fill));
}

// Concise single-line tooltip for hover in both expanded and collapsed rail modes.
export function spaceTooltip(w, i, g, platform) {
  const label = spaceLabel(w) || w?.id || "Space";
  const parts = [isClankie(w) ? `${label} (Clankie)` : label];
  if (g) {
    const repo = g.name && g.name.toLowerCase() !== label.toLowerCase() ? g.name : "";
    const branch = g.branch && g.branch !== "main" && g.branch !== "master" && g.branch.toLowerCase() !== label.toLowerCase() ? g.branch : "";
    const gitPart = [repo, branch].filter(Boolean).join(" / ");
    if (gitPart) parts.push(gitPart);
  } else if (w?.folder && w.name !== "~") {
    const tail = w.folder.replace(/\/+$/, "").split("/").slice(-2).join("/");
    if (tail && tail !== label) parts.push(tail);
  }
  const tabs = (w?.tabs ?? []).filter((tab) => !tab.settled);
  if (tabs.length) {
    parts.push(`${tabs.length} ${tabs.length === 1 ? "tab" : "tabs"}`);
    const counts = { blocked: 0, working: 0, done: 0 };
    for (const tab of tabs) if (tab.status in counts) counts[tab.status]++;
    const status = [
      counts.blocked ? `${counts.blocked} needs you` : "",
      counts.working ? `${counts.working} working` : "",
      counts.done ? `${counts.done} done` : "",
    ].filter(Boolean);
    if (status.length) parts.push(status.join(", "));
  }
  if (i >= 0 && i < 9) parts.push(platform === "macos" ? `⌃${i + 1}` : `Ctrl+${i + 1}`);
  return parts.join(" · ");
}

// A space speaks up only when something in it needs you.
function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

function tone(t, status) {
  return t[status] ?? t.unknown;
}

// An open space's tab (or a collapsed space needing attention): working spins,
// idle is a ring, done and blocked a dot.
function statusMark(t, status) {
  if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900);
  if (status === "idle") return div().size(7).mx(2).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  return div().size(7).mx(2).flex_none().rounded(4).bg(tone(t, status));
}

// Index panes once per render: lead pane per tab (agent > focused > first) and
// tabs with a native-browser handoff waiting on the user.
function tabPanesMap(ps) {
  const leadByTab = new Map();
  const handoffTabs = new Set();
  for (const p of ps) {
    if (p?.mod === "native-browser" && p.handoff?.message) handoffTabs.add(p.tab);
    const current = leadByTab.get(p.tab);
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) {
      leadByTab.set(p.tab, p);
    }
  }
  return { leadByTab, handoffTabs };
}

function browserLabel(p) {
  const title = (p?.title ?? "").trim();
  if (title && title !== "native-browser" && title !== "Browser") return title;
  if (p?.url) {
    try {
      const u = new URL(p.url);
      if (u.host) return u.host.replace(/^www\./, "");
    } catch {}
  }
  return "Browser";
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

export function tabName(tab, p) {
  const prog = p?.program?.name;
  const base = tab.named ? tab.name : prog ?? (p?.mod === "native-browser" ? browserLabel(p) : "Terminal");
  if (!p?.program?.agent) return base;
  const live = clean(p.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((p.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== p.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== p.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

function tabIcon(p, t) {
  if (p?.mod === "native-browser") {
    const path = p.icon || "mods/native-browser/browser.svg";
    return p.icon_tint === false
      ? image(path).w(14).h(14).flex_none()
      : svg(path).size(13).flex_none().text_color(p.icon_color || t.muted);
  }
  const prog = p?.program;
  if (!prog?.icon) return null;
  return prog.tint ? svg(prog.icon).size(14).flex_none().text_color(t.foreground) : image(prog.icon).w(14).h(14).flex_none();
}

export async function coreMachines() {
  const result = await hc(["machine", "ls", "--json"]);
  return result.code === 0 ? (JSON.parse(result.stdout).machines ?? []).filter(m => !m.temporary) : null;
}

export class SpaceList {
  constructor(cx, persist, scroll = null) {
    this.persist = persist;
    this.scroll = scroll;
    this.git = {}; // location key -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // location key -> when it was last looked at
    this.unsure = new Set(); // locations git couldn't answer for (a machine away)
    this.pending = new Set(); // locations to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its location key at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.tabPressed = null;
    this.tabOver = null;
    this.paneOver = null;
    this.dragScrollDir = 0;
    this.dragScrollIndex = -1;
    this.listCount = 0;
    this.rowKeys = [];
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.cursor = null;
    this.nav = [];
    this.machines = [];
    this.machinesLoaded = false;
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    try { this.open = new Set(JSON.parse(localStorage.getItem("spaces.open") ?? "[]")); } catch { this.open = new Set(); }
    if (checking()) return;
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => { if (window()?.visible) this.refreshMachines(cx); });
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, cx => { if (window()?.visible) this.checkNew(cx); });
    cx.timer.every(120, cx => { if (this.dragScrollDir) this.stepDragScroll(cx); });
  }

  isDragging() {
    return Boolean(this.pressed || this.tabPressed || shared("pane.drag"));
  }

  clearDrag() {
    this.pressed = null;
    this.over = null;
    this.tabPressed = null;
    this.tabOver = null;
    this.paneOver = null;
    this.dragScrollDir = 0;
    this.dragScrollIndex = -1;
  }

  sameMachine(fromId, target, sp = spaces()) {
    const source = sp.find(s => s.id === fromId);
    return Boolean(source && target && (source.machine ?? null) === (target.machine ?? null));
  }

  finishSpaceDrag(target, cx, sp = spaces()) {
    const from = this.pressed;
    const over = this.over;
    this.clearDrag();
    if (from === null) return false;
    const dest = target && from !== target.id && this.sameMachine(from, target, sp)
      ? target.id
      : (over && over !== from ? over : null);
    if (dest) {
      const index = sp.findIndex(s => s.id === dest);
      if (index !== -1) run("space.move", { id: from, index: index + 1 });
    } else if (target && from === target.id) {
      run("space.select", { id: target.id });
    }
    cx?.notify?.();
    return true;
  }

  dragRowIndex() {
    let key = null;
    if (this.tabOver?.kind === "tab") key = `tab:${this.tabOver.id}`;
    else if (this.tabOver?.kind === "space") key = `space:${this.tabOver.id}`;
    else if (this.over) key = `space:${this.over}`;
    else if (this.paneOver) key = this.paneOver;
    else if (this.tabPressed) key = `tab:${this.tabPressed.id}`;
    else if (this.pressed) key = `space:${this.pressed}`;
    const found = key ? (this.rowKeys ?? []).find((n) => n.key === key) : null;
    return found ? found.rowIndex : -1;
  }

  updateDragScroll(e, cx) {
    if (!this.isDragging()) {
      this.dragScrollDir = 0;
      this.dragScrollIndex = -1;
      return;
    }
    const y = e?.local_position?.y;
    const h = e?.bounds?.height;
    const header = 30;
    const edge = 40;
    let dir = 0;
    if (typeof y === "number" && typeof h === "number" && h > header) {
      if (y >= h - edge) dir = 1;
      else if (y <= header + edge) dir = -1;
    }
    if (dir === 0) {
      this.dragScrollDir = 0;
      this.dragScrollIndex = -1;
      return;
    }
    const rowIdx = this.dragRowIndex();
    if (dir !== this.dragScrollDir) {
      this.dragScrollDir = dir;
      this.dragScrollIndex = rowIdx;
      this.stepDragScroll(cx);
      return;
    }
    if (rowIdx >= 0) {
      if (dir > 0 && rowIdx > this.dragScrollIndex) this.dragScrollIndex = rowIdx;
      if (dir < 0 && (this.dragScrollIndex < 0 || rowIdx < this.dragScrollIndex)) this.dragScrollIndex = rowIdx;
    }
  }

  stepDragScroll(cx) {
    if (!this.isDragging() || !this.dragScrollDir || !(this.listCount > 0) || !this.scroll) {
      this.dragScrollDir = 0;
      this.dragScrollIndex = -1;
      return;
    }
    const current = this.dragScrollIndex >= 0 ? this.dragScrollIndex : (this.activeAt >= 0 ? this.activeAt : 0);
    const next = Math.max(0, Math.min(this.listCount - 1, current + this.dragScrollDir));
    if (next !== this.dragScrollIndex) {
      this.dragScrollIndex = next;
      this.scroll.scroll_to_item(next);
      cx.notify();
    }
  }

  save(key, value) {
    if (this.persist) localStorage.setItem(key, JSON.stringify(value));
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces(), ms = machines();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes(), ms);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now, ms)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps, ms) {
    // Moved there: what it knew of that place may be old.
    const { spaceByTab, locations } = spaceLocations(sp, ps);
    const at = Object.fromEntries(sp.map((s, i) => [s.id, locations[i].key]));
    const placeByKey = new Map();
    for (const loc of locations) if (loc.cwd) placeByKey.set(loc.key, loc.machine);
    const keys = new Set(placeByKey.keys());
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const busy = {};
    for (const p of ps) {
      const space = spaceByTab.get(p.tab);
      if (!p.terminal || !space) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[space], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    const returned = new Set();
    for (const m of ms) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) returned.add(m.name);
      this.ready[m.name] = ready;
    }
    const active = window()?.active;
    for (const [key, machine] of placeByKey) {
      if (returned.has(machine)) due.add(key);
      if (active && (this.git[key] || this.unsure.has(key)) && !this.folded.has(machine)
        && now - (this.checked[key] ?? 0) > FALLBACK) due.add(key);
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try {
        const known = await coreMachines();
        if (known) {
          this.machines = known;
          this.machinesLoaded = true;
          // Another version may have re-paired the machine while this store was inactive.
          let repaired = false;
          for (const machine of known) {
            if (machine.state !== "connected" || !Object.hasOwn(this.reconnecting, machine.name)) continue;
            if (this.reconnecting[machine.name].busy) continue;
            delete this.reconnecting[machine.name];
            repaired = true;
          }
          if (repaired) this.save("machines.reconnecting", this.reconnecting);
        }
      } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    this.save("machines.reconnecting", this.reconnecting);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          this.save("machines.reconnecting", this.reconnecting);
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        this.save("machines.folded", [...this.folded]);
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      this.save("machines.reconnecting", this.reconnecting);
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    openOverlay({ mod: "sheet-side", kind: "popup", width: 216, height: 260, props: { menu: "space", space: w.id } });
  }

  orderingDue(now, ms) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => ms.some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered(sp, ms, ps = panes()) {
    const { locations } = spaceLocations(sp, ps);
    const now = Date.now();
    const list = sp.map((w, i) => {
      const key = locations[i].key;
      if (!this.shown.has(w.id) && (key in this.git || now - (this.born[w.id] ??= now) > 1500))
        this.shown.add(w.id);
      return { w, i, g: this.git[key] ?? null };
    });
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const worktrees = new Map();
    for (const r of list) {
      if (!nested(r)) continue;
      if (!worktrees.has(r.g.repo)) worktrees.set(r.g.repo, []);
      worktrees.get(r.g.repo).push({ ...r, tree: true });
    }
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: false });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      for (const k of worktrees.get(r.g.repo) ?? []) out.push(k);
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, ms]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(now, ms)) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  initialCursor() {
    const active = spaces().find((s) => s.active);
    if (active) {
      if (this.open.has(active.id)) {
        const activeTab = (active.tabs ?? []).find((tab) => tab.active && !tab.settled);
        if (activeTab && this.nav.some((n) => n.key === `tab:${activeTab.id}`)) return `tab:${activeTab.id}`;
      }
      if (this.nav.some((n) => n.key === `space:${active.id}`)) return `space:${active.id}`;
    }
    return this.nav.find((n) => n.kind === "space")?.key ?? this.nav[0]?.key ?? null;
  }

  focusInitial(scroll = this.scroll) {
    this.cursor = this.initialCursor();
    const item = this.nav.find((n) => n.key === this.cursor);
    if (item && scroll?.scroll_to_item) scroll.scroll_to_item(item.rowIndex);
  }

  selectCursor(key, cx, scroll = this.scroll) {
    this.cursor = key;
    const item = this.nav.find((n) => n.key === key);
    if (item && scroll?.scroll_to_item) scroll.scroll_to_item(item.rowIndex);
    cx.notify();
  }

  handleKey(e, cx, scroll = this.scroll) {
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
    const saveOpen = () => this.save("spaces.open", [...this.open]);
    const toggleMachine = (machine) => {
      this.folded.has(machine) ? this.folded.delete(machine) : this.folded.add(machine);
      this.save("machines.folded", [...this.folded]);
      cx.notify();
    };
    if (k === "j" || k === "down") {
      cx.stop_propagation();
      this.selectCursor(this.nav[Math.min(this.nav.length - 1, idx + 1)].key, cx, scroll);
    } else if (k === "k" || k === "up") {
      cx.stop_propagation();
      this.selectCursor(this.nav[Math.max(0, idx - 1)].key, cx, scroll);
    } else if (k === "g") {
      cx.stop_propagation();
      const target = m.shift ? this.nav[this.nav.length - 1] : this.nav[0];
      this.selectCursor(target.key, cx, scroll);
    } else if (k === "l" || k === "right") {
      cx.stop_propagation();
      if (item.kind === "machine") {
        if (this.folded.has(item.machine)) {
          this.folded.delete(item.machine);
          this.save("machines.folded", [...this.folded]);
          cx.notify();
        } else if (this.nav[idx + 1]?.kind === "space" && this.nav[idx + 1].machine === item.machine) {
          this.selectCursor(this.nav[idx + 1].key, cx, scroll);
        }
      } else if (item.kind === "space") {
        const tabs = (item.space.tabs ?? []).filter((tab) => !tab.settled);
        if (tabs.length && !item.collapsed) {
          if (!this.open.has(item.space.id)) {
            this.open.add(item.space.id);
            saveOpen();
            cx.notify();
          } else {
            this.selectCursor(`tab:${tabs[0].id}`, cx, scroll);
          }
        } else {
          run("space.select", { id: item.space.id });
          run("focus.cycle", { direction: "pane" });
        }
      } else {
        run("tab.select", { id: item.tab.id });
        run("focus.cycle", { direction: "pane" });
      }
    } else if (k === "h" || k === "left") {
      cx.stop_propagation();
      if (item.kind === "tab") {
        this.selectCursor(`space:${item.space.id}`, cx, scroll);
      } else if (item.kind === "space") {
        if (this.open.has(item.space.id) && !item.collapsed) {
          this.open.delete(item.space.id);
          saveOpen();
          cx.notify();
        } else {
          const parentKey = `machine:${item.machine ?? "local"}`;
          if (this.nav.some((n) => n.key === parentKey)) this.selectCursor(parentKey, cx, scroll);
        }
      } else if (item.kind === "machine" && !this.folded.has(item.machine)) {
        this.folded.add(item.machine);
        this.save("machines.folded", [...this.folded]);
        cx.notify();
      }
    } else if (k === " " || k === "space") {
      cx.stop_propagation();
      if (item.kind === "machine") {
        toggleMachine(item.machine);
      } else if (item.kind === "space") {
        const tabs = (item.space.tabs ?? []).filter((tab) => !tab.settled);
        if (tabs.length && !item.collapsed) {
          this.open.has(item.space.id) ? this.open.delete(item.space.id) : this.open.add(item.space.id);
          saveOpen();
          cx.notify();
        } else {
          run("space.select", { id: item.space.id });
        }
      } else {
        run("tab.select", { id: item.tab.id });
      }
    } else if (k === "enter") {
      cx.stop_propagation();
      if (item.kind === "machine") {
        toggleMachine(item.machine);
      } else {
        if (item.kind === "space") run("space.select", { id: item.space.id });
        else run("tab.select", { id: item.tab.id });
        run("focus.cycle", { direction: "pane" });
      }
    }
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed, sp, ms, colors, hasFocus = false) {
    const ps = panes();
    const { leadByTab, handoffTabs } = tabPanesMap(ps);
    const rows = this.ordered(sp, ms, ps);
    const fromIndex = this.pressed === null ? -1 : sp.findIndex(s => s.id === this.pressed);
    const rowKeys = [];
    const nav = [];
    const drawAll = (list, offset) => {
      const out = [];
      let at = -1;
      for (const r of list) {
        if (r.w.active && at < 0) at = out.length;
        const fill = markFill(t, colors[r.w.id]);
        const rowIndex = offset + out.length;
        rowKeys.push({ key: `space:${r.w.id}`, rowIndex });
        nav.push({ key: `space:${r.w.id}`, kind: "space", space: r.w, machine: r.w.machine ?? null, collapsed, rowIndex });
        if (collapsed) {
          out.push(this.compact(r, t, fill, fromIndex, sp, handoffTabs, hasFocus));
        } else {
          out.push(this.row(r, t, fill, fromIndex, sp, handoffTabs, hasFocus));
          if (this.open.has(r.w.id)) {
            const visibleTabs = (r.w.tabs ?? []).filter((tab) => !tab.settled);
            const tabEls = this.tabRows(r.w, t, fill, leadByTab, handoffTabs, sp, hasFocus);
            visibleTabs.forEach((tab, ti) => {
              const tabRowIndex = offset + out.length + ti;
              rowKeys.push({ key: `tab:${tab.id}`, rowIndex: tabRowIndex });
              nav.push({ key: `tab:${tab.id}`, kind: "tab", tab, space: r.w, rowIndex: tabRowIndex });
            });
            out.push(...tabEls);
          }
        }
      }
      return [out, at];
    };
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes, expanded tab rows and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = ms.find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || sp.some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) {
        this.rowKeys = rowKeys;
        this.nav = [];
        this.listCount = 1;
        return [loadingRow(null)];
      }
      const [drawn, at] = drawAll(rows, 0);
      this.activeAt = at;
      this.rowKeys = rowKeys;
      this.nav = nav;
      this.listCount = drawn.length;
      return drawn;
    }
    const machineNames = [null, ...remote];
    const result = machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const headCur = hasFocus && this.cursor === `machine:${m ?? "local"}`;
      nav.push({ key: `machine:${m ?? "local"}`, kind: "machine", machine: m, rowIndex: before });
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(6).text_size(11).text_color(t.dim)
        .border_1().border_color(headCur ? t.accent : "#00000000")
        .when(headCur, el => el.bg(alpha(t.accent, "1f")))
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().when(!headCur, el => el.hover(s => s.bg(t.hover)))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          this.save("machines.folded", [...this.folded]);
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg("mods/workspace-chrome/plus.svg").size(10))))
        .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const [drawn, first] = folded ? [[], -1] : drawAll(mine, before + 1 + guidance.length);
      const items = [cell(head), ...guidance, ...(folded ? [] : mine.length ? drawn : [loading(m) ? loadingRow(m) : cell(empty)])];
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
    this.rowKeys = rowKeys;
    this.nav = nav;
    this.listCount = result.length;
    return result;
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).max_w(110).truncate().tooltip(where).child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree }, t, fill, fromIndex, sp, handoffTabs = new Set(), hasFocus = false) {
    const on = w.active;
    const open = this.open.has(w.id);
    const cur = hasFocus && this.cursor === `space:${w.id}`;
    const label = spaceLabel(w);
    const emoji = EMOJI.exec(label)?.[0];
    const letters = lettersOn();
    const visibleTabs = (w.tabs ?? []).filter((tab) => !tab.settled);
    const alertStatus = visibleTabs.some((tab) => handoffTabs.has(tab.id)) ? "blocked" : w.status;
    const paneDrag = shared("pane.drag");
    const paneSpaceTarget = Boolean(paneDrag && (paneDrag.machine ?? null) === (w.machine ?? null));
    const tabSpaceTarget = Boolean(this.tabPressed) && this.tabOver?.kind === "space" && this.tabOver.id === w.id && this.tabPressed.space !== w.id;
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(tree ? 28 : 30)
      .flex_none()
      .justify_center()
      .rounded(7)
      .tooltip(spaceTooltip(w, i, g, window()?.platform))
      .border_1()
      .border_color(cur || tabSpaceTarget ? t.accent : "#00000000")
      .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
      .when(!cur && tabSpaceTarget, (el) => el.bg(alpha(t.accent, "20")))
      .when(!cur && !tabSpaceTarget && on, (el) => el.bg(t.selected))
      .when(!cur && !tabSpaceTarget && !on, (el) => el.hover((s) => paneSpaceTarget ? s.bg(t.hover).border_color(t.accent) : s.bg(t.hover)))
      .when(!cur && !tabSpaceTarget && on && paneSpaceTarget, (el) => el.hover((s) => s.border_color(t.accent)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", (_e, cx) => {
        this.pressed = w.id;
        this.over = w.id;
        cx?.notify?.();
      })
      .on_mouse_move((_e, cx) => {
        if (shared("pane.drag")) this.paneOver = `space:${w.id}`;
        if (this.tabPressed) {
          const source = sp.find(s => s.id === this.tabPressed.space);
          const over = source && (source.machine ?? null) === (w.machine ?? null) && this.tabPressed.space !== w.id
            ? { kind: "space", id: w.id }
            : null;
          if (this.tabOver?.kind !== over?.kind || this.tabOver?.id !== over?.id) {
            this.tabOver = over;
            cx.notify();
          }
          return;
        }
        if (this.pressed === null) return;
        const over = this.sameMachine(this.pressed, w, sp) ? w.id : null;
        if (this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const pDrag = shared("pane.drag");
        if (pDrag && (pDrag.machine ?? null) === (w.machine ?? null)) {
          cx?.stop_propagation?.();
          setShared("pane.drag", null);
          this.clearDrag();
          run("pane.move", { pane: pDrag.pane, tab: "new", space: w.id });
          cx?.notify?.();
          return;
        }
        if (this.tabPressed) {
          cx?.stop_propagation?.();
          const from = this.tabPressed;
          const currentSpaces = spaces();
          this.clearDrag();
          if (from.space !== w.id && this.sameMachine(from.space, w, currentSpaces)) {
            run("tab.move", { id: from.id, space: w.id });
          }
          cx?.notify?.();
          return;
        }
        if (this.pressed !== null) {
          cx?.stop_propagation?.();
          this.finishSpaceDrag(w, cx, spaces());
        }
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree && letters, el => el.child(letterMark(label, fill, 18, 10.5)))
          .when(!tree && !letters, el => el.child(h_flex().w(15).flex_none().items_center().justify_center()
            .child(emoji ? div().text_size(13).child(emoji)
              : isClankie(w) ? clankieMark(fill, { active: on })
              : div().size(9).rounded(3).bg(fill))))
          .child(div().flex_initial().min_w(SIDE_MIN).truncate().text_color(on ? t.foreground : t.muted).child(emoji && !tree ? label.slice(emoji.length).trimStart() : label))
          .child(g ? this.gitTail(g, tree, label, t) : div().flex_1())
          .when(!open && (alertStatus === "blocked" || alertStatus === "done"), (el) => el.child(statusMark(t, alertStatus)))
          .when(visibleTabs.length > 0, (el) => el.child(div()
            .id(`space-open-${w.id}`)
            .flex_none()
            .p(2)
            .rounded(4)
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => {
              cx.stop_propagation();
              open ? this.open.delete(w.id) : this.open.add(w.id);
              this.save("spaces.open", [...this.open]);
              cx.notify();
            })
            .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))),
      );
  }

  tabRows(w, t, fill, leadByTab, handoffTabs = new Set(), sp = spaces(), hasFocus = false) {
    if (!this.open.has(w.id)) return [];
    const allTabs = w.tabs ?? [];
    const drag = this.tabPressed;
    const fromIdx = drag && drag.space === w.id ? allTabs.findIndex((x) => x.id === drag.id) : -1;
    return allTabs.filter((tab) => !tab.settled).map((tab) => {
      const p = leadByTab.get(tab.id);
      const icon = tabIcon(p, t);
      const on = w.active && tab.active;
      const cur = hasFocus && this.cursor === `tab:${tab.id}`;
      const paneDrag = shared("pane.drag");
      const paneTabTarget = Boolean(paneDrag && (paneDrag.machine ?? null) === (w.machine ?? null) && paneDrag.tab !== tab.id);
      const myIdx = allTabs.findIndex((x) => x.id === tab.id);
      const isDragged = drag?.id === tab.id && !(this.tabOver?.kind === "tab" && this.tabOver.id === tab.id);
      const isDropTarget = Boolean(drag) && this.tabOver?.kind === "tab" && this.tabOver.id === tab.id && drag.id !== tab.id;
      const dropBelow = drag?.space === w.id && fromIdx >= 0 && fromIdx < myIdx;
      const tabStatus = handoffTabs.has(tab.id) ? "blocked" : tab.status;
      return h_flex()
        .id(`space-tab-${tab.id}`)
        .relative()
        .h(26)
        .flex_none()
        .pl(30)
        .pr(8)
        .gap(7)
        .items_center()
        .rounded(7)
        .text_size(12.5)
        .border_1()
        .border_color(cur ? t.accent : on ? t.input : "#00000000")
        .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
        .when(!cur && on, (el) => el.bg(t.selected).child(div().absolute().left(2).w(2).h(12).rounded_full().bg(fill)))
        .when(!cur && !on, (el) => el.hover((s) => paneTabTarget ? s.bg(t.hover).border_color(t.accent) : s.bg(t.hover)))
        .when(!cur && on && paneTabTarget, (el) => el.hover((s) => s.border_color(t.accent)))
        .when(isDragged, (el) => el.opacity(0.5))
        .when(isDropTarget, (el) => el.child(
          div().absolute().left(24).right(6).h(2).bg(t.accent)
            .when(dropBelow, (line) => line.bottom(0))
            .when(!dropBelow, (line) => line.top(0)),
        ))
        .on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          this.tabPressed = { id: tab.id, space: w.id };
          this.tabOver = { kind: "tab", id: tab.id, space: w.id };
        })
        .on_mouse_move((_e, cx) => {
          if (shared("pane.drag")) this.paneOver = `tab:${tab.id}`;
          if (this.pressed !== null) {
            const over = this.sameMachine(this.pressed, w, sp) ? w.id : null;
            if (this.over !== over) {
              this.over = over;
              cx.notify();
            }
            return;
          }
          if (!this.tabPressed) return;
          const source = sp.find((s) => s.id === this.tabPressed.space);
          const over = source && (source.machine ?? null) === (w.machine ?? null)
            ? { kind: "tab", id: tab.id, space: w.id }
            : null;
          if (this.tabOver?.kind !== over?.kind || this.tabOver?.id !== over?.id) {
            this.tabOver = over;
            cx.notify();
          }
        })
        .on_mouse_up("left", (_e, cx) => {
          cx.stop_propagation();
          const pDrag = shared("pane.drag");
          if (pDrag && (pDrag.machine ?? null) === (w.machine ?? null) && pDrag.tab !== tab.id) {
            setShared("pane.drag", null);
            this.clearDrag();
            run("pane.move", { pane: pDrag.pane, tab: tab.id });
            cx.notify();
            return;
          }
          if (this.pressed !== null) {
            this.finishSpaceDrag(w, cx, spaces());
            return;
          }
          const from = this.tabPressed;
          this.clearDrag();
          if (!from) return;
          if (from.id === tab.id) {
            run("tab.select", { id: tab.id });
          } else {
            const currentSpaces = spaces();
            if (this.sameMachine(from.space, w, currentSpaces)) {
              const current = currentSpaces.find((s) => s.id === w.id);
              const index = (current?.tabs ?? []).findIndex((x) => x.id === tab.id);
              if (index !== -1) {
                if (from.space === w.id) run("tab.move", { id: from.id, index: index + 1 });
                else run("tab.move", { id: from.id, space: w.id, index: index + 1 });
              }
            }
          }
          cx.notify();
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: tab.id, space: w.id } } });
        })
        .when(Boolean(icon), (el) => el.child(icon))
        .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).when(on, (el) => el.font_weight(500)).child(tabName(tab, p)))
        .when(Boolean(tabStatus), (el) => el.child(statusMark(t, tabStatus)));
    });
  }

  compact({ w, i, g, tree }, t, fill, fromIndex = -1, sp = spaces(), handoffTabs = new Set(), hasFocus = false) {
    const label = spaceLabel(w);
    const emoji = EMOJI.exec(label)?.[0];
    const visibleTabs = (w.tabs ?? []).filter((tab) => !tab.settled);
    const alertStatus = visibleTabs.some((tab) => handoffTabs.has(tab.id)) ? "blocked" : w.status;
    const cur = hasFocus && this.cursor === `space:${w.id}`;
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded(6)
      .justify_center()
      .items_center()
      .border_1()
      .border_color(cur ? t.accent : "#00000000")
      .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
      .when(!cur && w.active, (el) => el.bg(t.selected))
      .when(!cur && !w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(2).right(2).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", (_e, cx) => {
        this.pressed = w.id;
        this.over = w.id;
        cx?.notify?.();
      })
      .on_mouse_move((_e, cx) => {
        if (this.pressed === null) return;
        const over = this.sameMachine(this.pressed, w, sp) ? w.id : null;
        if (this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const pDrag = shared("pane.drag");
        if (pDrag && (pDrag.machine ?? null) === (w.machine ?? null)) {
          cx?.stop_propagation?.();
          setShared("pane.drag", null);
          this.clearDrag();
          run("pane.move", { pane: pDrag.pane, tab: "new", space: w.id });
          cx?.notify?.();
          return;
        }
        if (this.pressed !== null) {
          cx?.stop_propagation?.();
          this.finishSpaceDrag(w, cx, spaces());
        }
      })
      .on_mouse_down("right", () => this.menu(w))
      .tooltip(spaceTooltip(w, i, g, window()?.platform))
      // The same mark as the open list (the color dot a size up), so a folded space is still recognised.
      .child(lettersOn() ? letterMark(label, fill, 18, 10.5)
        : emoji ? div().text_size(14).child(emoji)
        : isClankie(w) ? clankieMark(fill, { active: w.active, compact: true })
        : div().size(12).rounded(4).bg(fill).opacity(w.active ? 1 : 0.75))
      .child(div().absolute().right(2).text_size(10).text_color(tone(t, alertStatus)).child(glyph(alertStatus))));
  }

  rows(t, collapsed, sp, hasFocus = false) {
    const ms = machines();
    const colors = { ...(shared("space.colors") ?? {}) };
    let changed = false;
    // Absent spaces can be on a machine whose layout has not loaded yet.
    if (sp.length && this.machinesLoaded && ms.length && ms.every(m => m.layout === "ready")
      && this.machines.every(m => m.state === "connected" && ms.some(slot => slot.name === m.name))) {
      const ids = new Set(sp.map(p => p.id));
      for (const id of Object.keys(colors)) {
        if (ids.has(id)) continue;
        delete colors[id];
        changed = true;
      }
    }
    const counts = new Map(PALETTE.map(([token]) => [token, 0]));
    for (const color of Object.values(colors)) if (counts.has(color)) counts.set(color, counts.get(color) + 1);
    for (const p of sp) {
      if (colors[p.id] || p.name === "~") continue;
      let color = DEFAULT_COLOR;
      for (const [token, count] of counts) if (count < counts.get(color)) color = token;
      colors[p.id] = color;
      counts.set(color, counts.get(color) + 1);
      changed = true;
    }
    if (changed) setShared("space.colors", colors);
    return this.grouped(t, collapsed, sp, ms, colors, hasFocus);
  }
}
