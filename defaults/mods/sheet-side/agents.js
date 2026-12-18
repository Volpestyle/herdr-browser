import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, run, shared, setAgentOrder, window, layoutOptions } from "herdr";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
export const groupedBySpace = () => shared("agents.sort") === "grouped";

function alpha(color, aa) {
  if (typeof color !== "string" || !color.startsWith("#")) return color;
  const base = color.length === 9 ? color.slice(0, 7) : color;
  return base.length === 7 ? base + aa : color;
}

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function spaceLabel(w) {
  const name = w?.name ?? "";
  if (w?.id?.startsWith("clankie-") && !w.named) {
    const project = w.id.slice("clankie-".length);
    if (project && (!name || /^wt-[a-z0-9-]+$/i.test(name) || name === w.id)) return project;
  }
  return name;
}

export function browserHandoffs(allPanes = panes()) {
  return allPanes
    .filter(p => p?.mod === "native-browser" && p.handoff?.message)
    .sort((x, y) => {
      const tx = Date.parse(x.handoff.requested_at ?? "") || 0;
      const ty = Date.parse(y.handoff.requested_at ?? "") || 0;
      return ty - tx || String(x.pane).localeCompare(String(y.pane));
    });
}

function browserIcon(p, size, fallback) {
  const path = p?.icon || "mods/native-browser/browser.svg";
  if (p?.icon_tint === false) return image(path).size(size).flex_none();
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

function labelsFor(list, allPanes, spaceList, spaceNameOf) {
  const leads = new Map();
  for (const pane of allPanes) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaceList.flatMap(s => s.tabs ?? []).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name;
    const live = clean(lead?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
    const label = tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : a.title || a.program?.name || "";
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([spaceNameOf(a), detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function mark(t, status, compact = false) {
  if (status === "blocked") return h_flex().h(18).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
    .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child(compact ? "!" : "Needs you");
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.folded = new Set();
    this.cursor = null;
    this.nav = [];
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  initialCursor() {
    const cur = typeof focused === "function" ? focused() : null;
    if (cur?.pane && this.nav.some((n) => n.key === `bh:${cur.pane}`)) return `bh:${cur.pane}`;
    if (cur?.agent && this.nav.some((n) => n.key === `ag:${cur.agent}`)) return `ag:${cur.agent}`;
    return this.nav.find((n) => n.kind === "agent" || n.kind === "handoff")?.key ?? this.nav[0]?.key ?? null;
  }

  focusInitial(scroll) {
    this.cursor = this.initialCursor();
    const item = this.nav.find((n) => n.key === this.cursor);
    if (item && scroll?.scroll_to_item) scroll.scroll_to_item(item.rowIndex);
  }

  selectCursor(key, cx, scroll) {
    this.cursor = key;
    const item = this.nav.find((n) => n.key === key);
    if (item && scroll?.scroll_to_item) scroll.scroll_to_item(item.rowIndex);
    cx.notify();
  }

  toggleGroup(item, cx) {
    if (item.idle) {
      this.idleOpen = !this.idleOpen;
      if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
    } else if (this.folded.has(item.groupId)) {
      this.folded.delete(item.groupId);
    } else {
      this.folded.add(item.groupId);
    }
    cx.notify();
  }

  handleKey(e, cx, scroll) {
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
        if (item.listed) {
          run("pane.focus", { terminal: item.sub.address });
          run("focus.cycle", { direction: "pane" });
        } else {
          run("terminal.peek", { terminal: item.sub.address });
        }
      }
    };
    const isGroupOpen = (group) => (group.idle ? this.idleOpen : !this.folded.has(group.groupId));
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
      if (item.kind === "group") {
        if (!isGroupOpen(item)) {
          this.toggleGroup(item, cx);
        } else if (this.nav[idx + 1]?.groupId === item.groupId) {
          this.selectCursor(this.nav[idx + 1].key, cx, scroll);
        }
      } else if (item.kind === "agent" && item.subs > 0) {
        if (item.folded && !item.forced) {
          saveHelperChoices({ ...helperChoices(), [item.agent.address]: false });
          cx.notify();
        } else if (this.nav[idx + 1]?.parent === item.agent.address) {
          this.selectCursor(this.nav[idx + 1].key, cx, scroll);
        }
      } else {
        activate();
      }
    } else if (k === "h" || k === "left") {
      cx.stop_propagation();
      if (item.kind === "sub" && item.parent) {
        this.selectCursor(`ag:${item.parent}`, cx, scroll);
      } else if (item.kind === "agent") {
        if (item.subs > 0 && !item.folded && !item.forced) {
          saveHelperChoices({ ...helperChoices(), [item.agent.address]: true });
          cx.notify();
        } else if (item.groupId && this.nav.some((n) => n.key === `grp:${item.groupId}`)) {
          this.selectCursor(`grp:${item.groupId}`, cx, scroll);
        }
      } else if (item.kind === "handoff") {
        if (item.groupId && this.nav.some((n) => n.key === `grp:${item.groupId}`)) {
          this.selectCursor(`grp:${item.groupId}`, cx, scroll);
        }
      } else if (item.kind === "group" && isGroupOpen(item)) {
        this.toggleGroup(item, cx);
      }
    } else if (k === " " || k === "space") {
      cx.stop_propagation();
      if (item.kind === "group") {
        this.toggleGroup(item, cx);
      } else if (item.kind === "agent" && item.subs > 0 && !item.forced) {
        saveHelperChoices({ ...helperChoices(), [item.agent.address]: !item.folded });
        cx.notify();
      }
    } else if (k === "enter") {
      cx.stop_propagation();
      if (item.kind === "group") this.toggleGroup(item, cx);
      else activate();
    } else if (k === "p" && item.kind === "agent") {
      cx.stop_propagation();
      this.togglePin(item.agent, cx);
    }
  }

  row(t, a, { label, detail }, members, now, byPriority, folded, forced, spaceName, hasFocus = false) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - this.changed[a.address].at);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 15, t);
    const full = byPriority || a.pinned;
    const title = full ? spaceName || label : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    const cur = hasFocus && this.cursor === `ag:${a.address}`;
    return h_flex().id(`agent-${a.address}`).h(30).px(8).gap(7).rounded(7).flex_none().items_center()
      .border_1().border_color(cur ? t.accent : "#00000000")
      .when(cur, el => el.bg(alpha(t.accent, "1f")))
      .when(!cur && a.focused, el => el.bg(t.selected))
      .when(!cur, el => el.hover(s => s.bg(t.hover))).cursor_pointer()
      .tooltip([spaceName, detail, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(full && detail ? 112 : 200).truncate().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title))
        .when(full && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(this.hovered === a.address, el => el.child(
        div().id(`pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13))))
      .when(this.hovered !== a.address, el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration)))
      .child(mark(t, a.status, byPriority && !a.pinned));
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority, hasFocus = false) {
    const pic = appIcon(k.program, 14, t);
    const cur = hasFocus && this.cursor === `sub:${k.address}`;
    return h_flex().id(`helper-${parent}-${k.address}`).h(26).pl(28).pr(8).rounded(7).flex_none().items_center()
      .border_1().border_color(cur ? t.accent : "#00000000")
      .when(cur, el => el.bg(alpha(t.accent, "1f")))
      .when(!cur && k.address === shown, el => el.bg(t.selected))
      .when(!cur, el => el.hover(s => s.bg(t.hover))).cursor_pointer()
      .on_click(() => run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address }))
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, byPriority));
  }

  handoffRow(t, b, now, byPriority, rail, spaceById, hasFocus = false) {
    const sp = spaceById.get(b.space);
    const spName = (sp ? spaceLabel(sp) : "") || b.space_name || "";
    const site = browserSite(b);
    const msg = b.handoff.message;
    const at = Date.parse(b.handoff.requested_at ?? "");
    const when = Number.isFinite(at) ? at : 0;
    const tip = [spName, b.handoff.caller_label || b.handoff.caller, site, msg].filter(Boolean).join(" · ");
    const cur = hasFocus && this.cursor === `bh:${b.pane}`;
    if (rail) {
      return h_flex().flex_none().justify_center().child(h_flex().id(`bh-${b.pane}`).w(36).h(26).px(1).gap(3)
        .rounded(6).flex_none().items_center()
        .border_1().border_color(cur ? t.accent : "#00000000")
        .when(cur, el => el.bg(alpha(t.accent, "1f")))
        .when(!cur && b.focused, el => el.bg(t.selected))
        .when(!cur, el => el.hover(s => s.bg(t.hover)))
        .tooltip(tip).on_click(() => run("pane.focus", { pane: b.pane }))
        .child(h_flex().flex_1().min_w(0).justify_end().child(browserIcon(b, 14, t.muted)))
        .child(mark(t, "blocked", true)));
    }
    return h_flex().id(`bh-${b.pane}`).h(30).px(8).gap(7).rounded(7).flex_none().items_center()
      .border_1().border_color(cur ? t.accent : "#00000000")
      .when(cur, el => el.bg(alpha(t.accent, "1f")))
      .when(!cur && b.focused, el => el.bg(t.selected))
      .when(!cur, el => el.hover(s => s.bg(t.hover))).cursor_pointer()
      .tooltip(tip)
      .on_click(() => run("pane.focus", { pane: b.pane }))
      .child(browserIcon(b, 15, t.foreground))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(112).truncate().text_color(t.foreground).child(site))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`· ${msg}`)))
      .when(Boolean(when), el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(age(Math.max(0, now - when)))))
      .child(mark(t, "blocked", byPriority));
  }

  rows(t, rail, allPanes = panes(), handoffs = browserHandoffs(allPanes), hasFocus = false) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const spaceList = spaces();
    const spaceById = new Map(spaceList.filter(s => s?.id).map(s => [s.id, s]));
    const spaceNameOf = a => (spaceById.get(a.space) ? spaceLabel(spaceById.get(a.space)) : "") || a.space_name || "";
    const list = agents().map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    const byPriority = !groupedBySpace();
    if (byPriority) top.sort((a, b) => urgency(b.state) - urgency(a.state)
      || this.changed[b.agent.address].at - this.changed[a.agent.address].at
      || b.agent.seq - a.agent.seq);
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.map(({ agent }) => agent.address));
    const nav = [];
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) {
      const out = [
        ...handoffs.map((b, i) => {
          nav.push({ key: `bh:${b.pane}`, kind: "handoff", pane: b.pane, rowIndex: i });
          return this.handoffRow(t, b, now, byPriority, true, spaceById, hasFocus);
        }),
        ...ordered.map(({ agent: a }, i) => {
          nav.push({ key: `ag:${a.address}`, kind: "agent", agent: a, subs: 0, rowIndex: handoffs.length + i });
          const cur = hasFocus && this.cursor === `ag:${a.address}`;
          return h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
            .rounded(6).flex_none().items_center()
            .border_1().border_color(cur ? t.accent : "#00000000")
            .when(cur, el => el.bg(alpha(t.accent, "1f")))
            .when(!cur && a.focused, el => el.bg(t.selected))
            .when(!cur, el => el.hover(s => s.bg(t.hover)))
            .tooltip(`${spaceNameOf(a)} · ${a.tab_name}`).on_click(() => run("pane.focus", { pane: a.pane }))
            .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
            .child(mark(t, a.status, true)));
        }),
      ];
      this.nav = nav;
      return out;
    }

    const titles = labelsFor(ordered.map(({ agent }) => agent), allPanes, spaceList, spaceNameOf);
    const shown = focused()?.agent;
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    for (const item of rest) {
      const { agent, state } = item;
      const section = state ?? "idle";
      const id = byPriority ? `status-${section}` : `space-${agent.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(item);
      else groups.push({ id, label: byPriority ? sections[section] : spaceNameOf(agent), members: [item], state: byPriority ? section : null });
    }
    if (handoffs.length) {
      if (byPriority) {
        let needsYou = groups.find(g => g.id === "status-blocked");
        if (!needsYou) {
          needsYou = { id: "status-blocked", label: sections.blocked, members: [], state: "blocked" };
          const insertAt = groups[0]?.id === "pinned" ? 1 : 0;
          groups.splice(insertAt, 0, needsYou);
        }
        needsYou.members = [
          ...handoffs.map(b => ({ handoff: b, state: "blocked" })),
          ...needsYou.members,
        ];
      } else {
        for (const b of handoffs) {
          const id = `space-${b.space ?? ""}`;
          let group = groups.find(g => g.id === id);
          if (!group) {
            const sp = spaceById.get(b.space);
            group = { id, label: (sp ? spaceLabel(sp) : "") || b.space_name || "Browser", members: [], state: null };
            groups.unshift(group);
          }
          group.members.unshift({ handoff: b, state: "blocked" });
        }
      }
    }
    const out = [];
    const choices = helperChoices();
    for (const { id, label, members, state } of groups) {
      const idle = state === "idle";
      const open = idle ? this.idleOpen : !this.folded.has(id);
      const topStatus = members.reduce((top, member) => {
        const st = member.handoff ? "blocked" : member.agent.status;
        return urgency(st) > urgency(top) ? st : top;
      }, null);
      const headCur = hasFocus && this.cursor === `grp:${id}`;
      nav.push({ key: `grp:${id}`, kind: "group", groupId: id, idle, rowIndex: out.length });
      const header = h_flex().id(`agent-section-${id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim).child(div().font_medium().truncate().child(label))
        .when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))))
        .rounded(7).border_1().border_color(headCur ? t.accent : "#00000000")
        .when(headCur, el => el.bg(alpha(t.accent, "1f")))
        .when(!headCur, el => el.hover(s => s.bg(t.hover))).cursor_pointer()
        .on_click((_e, cx) => {
          if (idle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && !byPriority && topStatus && topStatus !== "idle", el => el.child(mark(t, topStatus, true)))
        .when(!open || idle, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      out.push(header);
      if (!open) continue;
      for (const member of members) {
        if (member.handoff) {
          nav.push({ key: `bh:${member.handoff.pane}`, kind: "handoff", pane: member.handoff.pane, groupId: id, rowIndex: out.length });
          out.push(this.handoffRow(t, member.handoff, now, byPriority, false, spaceById, hasFocus));
          continue;
        }
        const a = member.agent;
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        nav.push({ key: `ag:${a.address}`, kind: "agent", agent: a, groupId: id, subs: kids.length, folded, forced, rowIndex: out.length });
        out.push(this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced, spaceNameOf(a), hasFocus));
        if (folded) continue;
        for (const k of kids) {
          nav.push({ key: `sub:${k.terminal.address}`, kind: "sub", sub: k.terminal, parent: a.address, groupId: id, listed: listed.has(k.terminal.address), rowIndex: out.length });
          out.push(this.subRow(t, a.address, k, shown, listed, byPriority, hasFocus));
        }
      }
    }
    this.nav = nav;
    return out;
  }
}
