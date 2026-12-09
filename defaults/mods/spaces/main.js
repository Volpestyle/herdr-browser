// Workspace spaces: color-coded dots (ringed beacon for Clankie fleets),
// worktrees under their checkout, grouped by machine when more than one is known.
// After a space's name, the repo its first terminal is in now, only where unusual:
// branch, ahead/behind. Its chevron opens it to list its tabs with each one's
// agent state. Click to switch, right-click for its menu and color, drag to reorder.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, focused, nextCommand, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout } from "herdr";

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

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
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

// What a stored color name looks like on a space dot (the same in every mod
// that draws space marks): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

function alpha(color, aa) {
  if (typeof color !== "string" || !color.startsWith("#")) return color;
  const base = color.length === 9 ? color.slice(0, 7) : color;
  return base.length === 7 ? base + aa : color;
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

function spaceFill(w, t, colors) {
  const stored = colors?.[w?.id];
  if (stored) return stored.startsWith("#") ? stored : (MARK[stored] ?? t[stored]);
  if (w?.name === "~") return t.dim;
  return MARK.ansi6 ?? t.ansi6;
}

// Regular spaces get a clean colored dot (with a soft halo when active);
// Clankie fleet spaces get a concentric colored ring + core beacon.
function spaceMark(w, fill, { active = false, compact = false } = {}) {
  const slot = compact ? 16 : 16;
  const dot = compact ? 10 : 8;
  if (isClankie(w)) {
    const ring = compact ? 14 : 13;
    return h_flex()
      .size(slot)
      .flex_none()
      .items_center()
      .justify_center()
      .child(
        h_flex()
          .size(ring)
          .rounded_full()
          .border(1.5)
          .border_color(fill)
          .when(active, (el) => el.bg(alpha(fill, "2b")))
          .items_center()
          .justify_center()
          .child(div().size(5).rounded_full().bg(fill)),
      );
  }
  return h_flex()
    .size(slot)
    .flex_none()
    .items_center()
    .justify_center()
    .child(
      h_flex()
        .size(active ? (compact ? 16 : 14) : dot)
        .rounded_full()
        .when(active, (el) => el.bg(alpha(fill, "2b")))
        .items_center()
        .justify_center()
        .child(div().size(dot).rounded_full().bg(fill)),
    );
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

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

// An open space's tab: working spins, idle is a ring, done and blocked a dot.
function mark(t, status) {
  if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900);
  if (status === "idle") return div().size(7).mx(2).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  return div().size(7).mx(2).flex_none().rounded(4).bg(tone(t, status));
}

// What a tab runs: its agent, else its focused pane, else its first.
function lead(tab, ps) {
  const mine = ps.filter((p) => p.tab === tab.id);
  return mine.find((p) => p.program?.agent) ?? mine.find((p) => p.focused) ?? mine[0];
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

function tabName(tab, p) {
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

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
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
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.focus = cx?.focus_handle?.() ?? null;
    this.cursor = null;
    this.nav = [];
    this.machines = [];
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    try { this.open = new Set(JSON.parse(localStorage.getItem("spaces.open") ?? "[]")); } catch { this.open = new Set(); }
    if (this.focus && typeof nextCommand === "function" && cx?.spawn) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "focus") {
            this.focus.focus();
            this.cursor = this.initialCursor();
            const item = this.nav.find((n) => n.key === this.cursor);
            if (item) this.scroll.scroll_to_item(item.rowIndex);
            cx.notify();
          }
        }
      });
    }
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    cx.timer.every(120, (cx) => {
      if (this.dragScrollDir) this.stepDragScroll(cx);
    });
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

  sameMachine(fromId, target) {
    const source = spaces().find(s => s.id === fromId);
    return Boolean(source && target && (source.machine ?? null) === (target.machine ?? null));
  }

  finishSpaceDrag(target, cx) {
    const from = this.pressed;
    const over = this.over;
    this.clearDrag();
    if (from === null) return false;
    const dest = target && from !== target.id && this.sameMachine(from, target)
      ? target.id
      : (over && over !== from ? over : null);
    if (dest) {
      const index = spaces().findIndex(s => s.id === dest);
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
    const found = key ? (this.nav ?? []).find((n) => n.key === key) : null;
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
    const header = 31;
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
    if (!this.isDragging() || !this.dragScrollDir || !(this.listCount > 0)) {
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

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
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
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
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
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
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
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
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
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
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
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu", kind: "popup", width: 216, height: 290, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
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

  hasFocus() {
    return typeof focused === "function" && focused()?.block === "spaces";
  }

  initialCursor() {
    const active = spaces().find((s) => s.active);
    if (active) {
      if (this.open.has(active.id)) {
        const activeTab = (active.tabs ?? []).find((tab) => tab.active && !tab.settled);
        if (activeTab) return `tab:${activeTab.id}`;
      }
      return `space:${active.id}`;
    }
    return this.nav[0]?.key ?? null;
  }

  selectCursor(key, cx) {
    this.cursor = key;
    const item = this.nav.find((n) => n.key === key);
    if (item) this.scroll.scroll_to_item(item.rowIndex);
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
    const saveOpen = () => localStorage.setItem("spaces.open", JSON.stringify([...this.open]));
    if (k === "j" || k === "down") {
      cx.stop_propagation();
      const next = this.nav[Math.min(this.nav.length - 1, idx + 1)];
      this.selectCursor(next.key, cx);
    } else if (k === "k" || k === "up") {
      cx.stop_propagation();
      const prev = this.nav[Math.max(0, idx - 1)];
      this.selectCursor(prev.key, cx);
    } else if (k === "g") {
      cx.stop_propagation();
      const target = m.shift ? this.nav[this.nav.length - 1] : this.nav[0];
      this.selectCursor(target.key, cx);
    } else if (k === "l" || k === "right") {
      cx.stop_propagation();
      if (item.kind === "space") {
        const tabs = (item.space.tabs ?? []).filter((tab) => !tab.settled);
        if (tabs.length) {
          if (!this.open.has(item.space.id)) {
            this.open.add(item.space.id);
            saveOpen();
            cx.notify();
          } else {
            this.selectCursor(`tab:${tabs[0].id}`, cx);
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
        this.selectCursor(`space:${item.space.id}`, cx);
      } else if (this.open.has(item.space.id)) {
        this.open.delete(item.space.id);
        saveOpen();
        cx.notify();
      }
    } else if (k === " " || k === "space") {
      cx.stop_propagation();
      if (item.kind === "space") {
        const tabs = (item.space.tabs ?? []).filter((tab) => !tab.settled);
        if (tabs.length) {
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
      if (item.kind === "space") run("space.select", { id: item.space.id });
      else run("tab.select", { id: item.tab.id });
      run("focus.cycle", { direction: "pane" });
    }
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed) {
    const rows = this.ordered();
    const ps = panes();
    const nav = [];
    const drawAll = (list, offset) => {
      const out = [];
      let at = -1;
      for (const r of list) {
        if (r.w.active && at < 0) at = out.length;
        const spaceRowIndex = offset + out.length;
        nav.push({ key: `space:${r.w.id}`, kind: "space", space: r.w, rowIndex: spaceRowIndex });
        if (collapsed) {
          out.push(this.compact(r, t));
        } else {
          out.push(this.row(r, t));
          if (this.open.has(r.w.id)) {
            const visibleTabs = (r.w.tabs ?? []).filter((tab) => !tab.settled);
            const tabEls = this.tabRows(r.w, t, ps);
            visibleTabs.forEach((tab, ti) => {
              nav.push({ key: `tab:${tab.id}`, kind: "tab", tab, space: r.w, rowIndex: offset + out.length + ti });
            });
            out.push(...tabEls);
          }
        }
      }
      return [out, at];
    };
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) { this.nav = nav; return [loadingRow(null)]; }
      const [drawn, at] = drawAll(rows, 0);
      this.activeAt = at;
      this.nav = nav;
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
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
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
    this.nav = nav;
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
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const open = this.open.has(w.id);
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const fill = spaceFill(w, t, colors);
    const label = spaceLabel(w);
    const tip = spaceTooltip(w, i, g, window()?.platform);
    const cur = this.hasFocus() && this.cursor === `space:${w.id}`;
    const paneDrag = shared("pane.drag");
    const paneSpaceTarget = Boolean(paneDrag && (paneDrag.machine ?? null) === (w.machine ?? null));
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .tooltip(tip)
      .border_1()
      .border_color(cur ? t.accent : "#00000000")
      .when(cur, (el) => el.bg(alpha(t.accent, "1f")))
      .when(!cur && on, (el) => el.bg(t.selected))
      .when(!cur && !on, (el) => el.hover((s) => paneSpaceTarget ? s.bg(t.hover).border_color(t.accent) : s.bg(t.hover)))
      .when(!cur && on && paneSpaceTarget, (el) => el.hover((s) => s.border_color(t.accent)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .when(Boolean(this.tabPressed) && this.tabOver?.kind === "space" && this.tabOver.id === w.id && this.tabPressed.space !== w.id, (el) => el.border_1().border_color(t.accent).bg(alpha(t.accent, "20")))
      .on_mouse_down("left", (_e, cx) => {
        this.pressed = w.id;
        this.over = w.id;
        cx?.notify?.();
      })
      .on_mouse_move((_e, cx) => {
        if (shared("pane.drag")) this.paneOver = `space:${w.id}`;
        if (this.tabPressed) {
          const source = spaces().find(s => s.id === this.tabPressed.space);
          const over = source && (source.machine ?? null) === (w.machine ?? null) && this.tabPressed.space !== w.id
            ? { kind: "space", id: w.id }
            : null;
          if (this.tabOver?.kind !== over?.kind || this.tabOver?.id !== over?.id) {
            this.tabOver = over;
            cx.notify();
          }
          return;
        }
        const over = this.pressed !== null && this.sameMachine(this.pressed, w) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const pDrag = shared("pane.drag");
        if (pDrag && (pDrag.machine ?? null) === (w.machine ?? null)) {
          cx.stop_propagation();
          setShared("pane.drag", null);
          this.clearDrag();
          run("pane.move", { pane: pDrag.pane, tab: "new", space: w.id });
          cx.notify();
          return;
        }
        if (this.tabPressed) {
          cx?.stop_propagation?.();
          const from = this.tabPressed;
          const over = this.tabOver;
          this.clearDrag();
          if (over?.kind === "space" && over.id === w.id && from.space !== w.id) {
            run("tab.move", { id: from.id, space: w.id });
          }
          cx?.notify?.();
          return;
        }
        if (this.pressed !== null) {
          cx?.stop_propagation?.();
          this.finishSpaceDrag(w, cx);
        }
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree, el => el.child(spaceMark(w, fill, { active: on })))
          .child(div().flex_initial().min_w(SIDE_MIN).truncate().text_color(t.foreground).child(label))
          .child(g ? this.gitTail(g, tree, label, t) : div().flex_1())
          .when(!open && (w.status === "blocked" || w.status === "done"), (el) => el.child(mark(t, w.status)))
          .when(w.tabs?.length > 0, (el) => el.child(div()
            .id(`space-open-${w.id}`)
            .flex_none()
            .p(2)
            .rounded(4)
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => {
              cx.stop_propagation();
              open ? this.open.delete(w.id) : this.open.add(w.id);
              localStorage.setItem("spaces.open", JSON.stringify([...this.open]));
              cx.notify();
            })
            .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))),
      );
  }

  tabRows(w, t, ps) {
    if (!this.open.has(w.id)) return [];
    const fill = spaceFill(w, t, shared("space.colors") ?? {});
    const allTabs = w.tabs ?? [];
    const drag = this.tabPressed;
    const fromIdx = drag && drag.space === w.id ? allTabs.findIndex((x) => x.id === drag.id) : -1;
    return allTabs.filter((tab) => !tab.settled).map((tab) => {
      const p = lead(tab, ps);
      const icon = tabIcon(p, t);
      const on = w.active && tab.active;
      const cur = this.hasFocus() && this.cursor === `tab:${tab.id}`;
      const paneDrag = shared("pane.drag");
      const paneTabTarget = Boolean(paneDrag && (paneDrag.machine ?? null) === (w.machine ?? null) && paneDrag.tab !== tab.id);
      const myIdx = allTabs.findIndex((x) => x.id === tab.id);
      const isDragged = drag?.id === tab.id && !(this.tabOver?.kind === "tab" && this.tabOver.id === tab.id);
      const isDropTarget = Boolean(drag) && this.tabOver?.kind === "tab" && this.tabOver.id === tab.id && drag.id !== tab.id;
      const dropBelow = drag?.space === w.id && fromIdx >= 0 && fromIdx < myIdx;
      return h_flex()
        .id(`space-tab-${tab.id}`)
        .relative()
        .h(26)
        .flex_none()
        .pl(35)
        .pr(8)
        .gap(8)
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
          div().absolute().left(28).right(6).h(2).bg(t.accent)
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
            const over = this.sameMachine(this.pressed, w) ? w.id : null;
            if (this.over !== over) {
              this.over = over;
              cx.notify();
            }
            return;
          }
          if (!this.tabPressed) return;
          const source = spaces().find((s) => s.id === this.tabPressed.space);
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
            this.finishSpaceDrag(w, cx);
            return;
          }
          const from = this.tabPressed;
          const over = this.tabOver;
          this.clearDrag();
          if (!from) return;
          if (from.id === tab.id) {
            run("tab.select", { id: tab.id });
          } else if (over?.kind === "tab" && over.id === tab.id) {
            const current = spaces().find((s) => s.id === w.id);
            const index = (current?.tabs ?? []).findIndex((x) => x.id === tab.id);
            if (index !== -1) {
              if (from.space === w.id) run("tab.move", { id: from.id, index: index + 1 });
              else run("tab.move", { id: from.id, space: w.id, index: index + 1 });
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
        .when(Boolean(tab.status), (el) => el.child(mark(t, tab.status)));
    });
  }

  compact({ w, i, g, tree }, t) {
    const colors = shared("space.colors") ?? {};
    const fill = spaceFill(w, t, colors);
    const tip = spaceTooltip(w, i, g, window()?.platform);
    const alert = w.status === "blocked" || w.status === "done";
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(28)
      .rounded(7)
      .justify_center()
      .items_center()
      .cursor_pointer()
      .tooltip(tip)
      .when(w.active, (el) => el.bg(t.selected).child(div().absolute().left(1).w(2).h(14).rounded_full().bg(fill)))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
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
        const over = this.pressed !== null && this.sameMachine(this.pressed, w) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        if (this.pressed !== null) {
          cx.stop_propagation();
          this.finishSpaceDrag(w, cx);
        }
      })
      .on_mouse_down("right", () => this.menu(w))
      .when(Boolean(tree), (el) => el.child(svg("mods/workspace-chrome/branch.svg").size(12).flex_none().text_color(w.active ? t.foreground : t.dim)))
      .when(!tree, (el) => el.child(spaceMark(w, fill, { active: w.active, compact: true })))
      .when(alert, (el) => el.child(div().absolute().top(4).right(4).size(7).rounded_full().border_1().border_color(t.chrome).bg(tone(t, w.status))))
      .when(w.status === "working", (el) => el.child(div().absolute().top(3).right(3).child(svg("mods/workspace-chrome/spinner.svg").size(9).text_color(t.working).spin(900)))));
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const list = this.grouped(t, collapsed);
    this.listCount = list.length;
    // Bring the active space into view when it, or its place in the list, changes; a row already in view stays put.
    const active = sp.find(p => p.active)?.id;
    if (!this.isDragging() && (active !== this.revealed || this.activeAt !== this.revealedAt)) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    const hasFocus = this.hasFocus();
    return v_flex().id("spaces-root").relative().size_full().min_h(0).bg(t.chrome).text_size(13)
      .when(Boolean(this.focus), el => el.track_focus(this.focus))
      .on_key_down((e, cx) => this.handleKey(e, cx))
      .on_mouse_move((e, cx) => this.updateDragScroll(e, cx))
      .on_hover((hovered) => { if (!hovered) { this.dragScrollDir = 0; this.dragScrollIndex = -1; } })
      .on_mouse_up("left", (_e, cx) => {
        if (this.pressed !== null) {
          this.finishSpaceDrag(null, cx);
        } else if (this.tabPressed) {
          this.clearDrag();
          cx.notify();
        }
      })
      .when(hasFocus, el => el.child(div().absolute().left(0).top(0).bottom(0).w(2).bg(t.accent)))
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(hasFocus ? t.accent : t.dim)
        .when(hasFocus, el => el.font_semibold())
        .when(collapsed, el => el.pl(0).pr(0).justify_center())
        .when(!collapsed, el => el.child("Spaces"))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().id("spaces-list").flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        .on_size_change((_size, cx) => { if (!this.isDragging() && this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => {
          if (this.pressed !== null) {
            cx.stop_propagation();
            this.finishSpaceDrag(null, cx);
          } else {
            this.clearDrag();
            cx.notify();
          }
        })
        .children(list));
  }
}
