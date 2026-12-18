import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const spacesSource = (await readFile(new URL("../defaults/mods/sheet-side/spaces.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");

const agentsSource = (await readFile(new URL("../defaults/mods/sheet-side/agents.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");

type ElementNode = {
  nodeId: string;
  calls: Record<string, unknown[]>;
  handlers: Record<string, (...args: any[]) => void>;
  kids: any[];
  findById(id: string): ElementNode | null;
  texts(): string[];
};

function makeElement(svgs: { path: string; color?: unknown }[], imgs: string[]): any {
  const node: ElementNode = {
    nodeId: "",
    calls: {},
    handlers: {},
    kids: [],
    findById(target: string): ElementNode | null {
      if (node.nodeId === target) return node;
      for (const child of node.kids) {
        if (child && typeof child === "object" && typeof child.findById === "function") {
          const hit = child.findById(target);
          if (hit) return hit;
        }
      }
      return null;
    },
    texts(): string[] {
      const out: string[] = [];
      for (const child of node.kids) {
        if (typeof child === "string") out.push(child);
        else if (child && typeof child === "object" && typeof child.texts === "function") out.push(...child.texts());
      }
      return out;
    },
  };
  const proxy: any = new Proxy(node, {
    get(_, method) {
      if (method === "__node") return node;
      if (method === "nodeId" || method === "calls" || method === "handlers" || method === "kids" || method === "findById" || method === "texts") {
        return (node as any)[method];
      }
      return (...args: any[]) => {
        if (method === "id") node.nodeId = String(args[0]);
        else if (method === "when") { if (args[0]) args[1](proxy); }
        else if (method === "child") node.kids.push(args[0]?.__node ?? args[0]);
        else if (method === "children") node.kids.push(...args[0].map((c: any) => c?.__node ?? c));
        else if (String(method).startsWith("on_")) {
          const key = method === "on_mouse_down" || method === "on_mouse_up" ? `${String(method)}:${args[0]}` : String(method);
          node.handlers[key] = args.at(-1);
        } else {
          node.calls[String(method)] = args;
        }
        return proxy;
      };
    },
  });
  return { proxy, node, svgs, imgs };
}

function spaceHarness(opts: {
  spaces?: any[];
  panes?: any[];
  storage?: Map<string, string>;
  sharedState?: Record<string, unknown>;
} = {}) {
  const storage = opts.storage ?? new Map<string, string>();
  const sharedState: Record<string, unknown> = { ...(opts.sharedState ?? {}) };
  const ran: [string, unknown][] = [];
  const overlays: unknown[] = [];
  const svgs: { path: string; color?: unknown }[] = [];
  const imgs: string[] = [];
  const scrollCalls: number[] = [];
  const timers: ((cx: any) => void)[] = [];
  const snapshot = opts.spaces ?? [];
  const paneSnapshot = opts.panes ?? [];

  const elFactory = () => makeElement(svgs, imgs).proxy;
  const svgFactory = (path: string) => {
    const el = makeElement(svgs, imgs);
    svgs.push({ path, get color() { return el.node.calls.text_color?.[0]; } });
    return el.proxy;
  };
  const imgFactory = (path: string) => {
    imgs.push(path);
    return makeElement(svgs, imgs).proxy;
  };

  const bindings: Record<string, unknown> = {
    div: elFactory,
    v_flex: elFactory,
    h_flex: elFactory,
    svg: svgFactory,
    image: imgFactory,
    spaces: () => snapshot,
    machines: () => [{ name: null, layout: "ready" }],
    panes: () => paneSnapshot,
    run: (cmd: string, args: unknown) => ran.push([cmd, args]),
    openOverlay: (spec: unknown) => overlays.push(spec),
    exec: async () => ({ code: 1, stdout: "", stderr: "not a git repository" }),
    hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" }),
    shared: (key: string) => sharedState[key] ?? null,
    setShared: (key: string, val: unknown) => { sharedState[key] = val; },
    watchFolder: () => ({ cancel() {} }),
    window: () => ({ active: true, visible: true, platform: "macos" }),
    checking: () => false,
    layoutOptions: () => ({ space_marks: "color" }),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
  };

  const exports = new Function(...Object.keys(bindings), `${spacesSource}\nreturn { SpaceList, spaceLabel, tabName };`)(...Object.values(bindings));
  const cx = {
    notify() {},
    stop_propagation() {},
    spawn() {},
    timer: { every(_ms: number, fn: (cx: any) => void) { timers.push(fn); } },
  };
  const scroll = { scroll_to_item(index: number) { scrollCalls.push(index); } };
  const list = new exports.SpaceList(cx, true, scroll);
  const t = new Proxy({ blocked: "#e06c75", done: "#98c379", working: "#e5c07b", idle: "#777777", accent: "#61afef", foreground: "#ffffff", muted: "#aaaaaa", dim: "#666666", selected: "#222222", hover: "#111111", input: "#333333", chrome: "#000000", ansi6: "#22a99a" } as Record<string, string>, {
    get: (target, prop: string) => target[prop] ?? "#000000",
  });
  return { list, cx, t, storage, sharedState, ran, overlays, svgs, imgs, scrollCalls, timers, snapshot, ...exports };
}

test("sheet-side spaces expand and collapse per-space tab/agent lists and persist spaces.open", () => {
  const snapshot = [
    {
      id: "s1",
      name: "~",
      folder: "/Users/james",
      active: false,
      status: "done",
      tabs: [
        { id: "t1", name: "1", named: false, active: true, status: "working", settled: false },
        { id: "t2", name: "", named: false, active: false, status: null, settled: false },
        { id: "t3", name: "old", named: true, active: false, status: "done", settled: true },
      ],
    },
    {
      id: "clankie-roblox-afterburn",
      name: "wt-harmonize-v4-roster",
      named: false,
      folder: "/repo/.local/wt-harmonize-v4-roster",
      active: true,
      status: "working",
      tabs: [{ id: "t4", name: "worker-1", named: true, active: true, status: "working", settled: false }],
    },
  ];
  const paneSnapshot = [
    { pane: "p1", tab: "t1", terminal: "t2n7", title: "Expand provisioning API", program: { key: "codex", name: "Codex", agent: true, icon: "icons/codex.png", tint: false }, focused: true },
    { pane: "p2", tab: "t2", mod: "native-browser", title: "Linear", url: "https://linear.app/vibes", icon: "mods/native-browser/sites/linear.svg", icon_tint: true, icon_color: "#5E6AD2", handoff: { message: "Sign in" } },
    { pane: "p4", tab: "t4", terminal: "t2xr", title: "worker-1", program: { key: "codex", name: "Codex", agent: true }, focused: true },
  ];

  const h = spaceHarness({ spaces: snapshot, panes: paneSnapshot });
  let rows = h.list.rows(h.t, false, snapshot);
  // Both spaces start collapsed: only 2 space rows, activeAt points at index 1.
  expect(rows).toHaveLength(2);
  expect(h.list.activeAt).toBe(1);
  // Unnamed clankie worktree space uses cleaned project name.
  expect(rows[1].texts()).toContain("roblox-afterburn");

  // Click chevron on s1 to expand its tabs.
  const openBtn = rows[0].findById("space-open-s1")!;
  expect(openBtn).toBeTruthy();
  openBtn.handlers["on_mouse_down:left"]({}, h.cx);
  expect(JSON.parse(h.storage.get("spaces.open")!)).toEqual(["s1"]);

  rows = h.list.rows(h.t, false, snapshot);
  // s1 + 2 non-settled tabs (t3 settled skipped) + clankie-roblox-afterburn = 4 rows; activeAt shifts to 3.
  expect(rows).toHaveLength(4);
  expect(h.list.activeAt).toBe(3);
  expect(rows[1].nodeId).toBe("space-tab-t1");
  expect(rows[1].texts()).toContain("Expand provisioning API");
  expect(rows[2].nodeId).toBe("space-tab-t2");
  expect(rows[2].texts()).toContain("Linear");
  // Browser handoff surfaces as blocked status mark on tab t2.
  expect(JSON.stringify(rows[2])).toContain("#e06c75");
  expect(h.svgs.find((s) => s.path === "mods/native-browser/sites/linear.svg")?.color).toBe("#5E6AD2");

  // Clicking a tab selects it.
  rows[1].handlers["on_mouse_down:left"]({}, h.cx);
  rows[1].handlers["on_mouse_up:left"]({}, h.cx);
  expect(h.ran).toEqual([["tab.select", { id: "t1" }]]);
});

test("sheet-side spaces support dragging spaces across expanded tabs, moving tabs, and dropping dragged panes", () => {
  const snapshot = [
    { id: "s1", name: "one", folder: "/a", active: true, tabs: [{ id: "t1", name: "alpha", named: true }, { id: "t2", name: "beta", named: true }] },
    { id: "s2", name: "two", folder: "/b", active: false, tabs: [{ id: "t3", name: "gamma", named: true }] },
  ];
  const h = spaceHarness({
    spaces: snapshot,
    storage: new Map([["spaces.open", JSON.stringify(["s1", "s2"])]]),
  });

  const rows = h.list.rows(h.t, false, snapshot);
  const byId = new Map<string, ElementNode>(rows.map((r: ElementNode) => [r.nodeId, r]));

  // Drag space s2 onto expanded tab t1 of s1 -> space.move to index 1.
  byId.get("space-s2")!.handlers["on_mouse_down:left"]({}, h.cx);
  byId.get("space-tab-t1")!.handlers["on_mouse_move"]({}, h.cx);
  expect(h.list.over).toBe("s1");
  byId.get("space-tab-t1")!.handlers["on_mouse_up:left"]({}, h.cx);
  expect(h.ran).toEqual([["space.move", { id: "s2", index: 1 }]]);

  // Drag tab t1 onto space s2 -> tab.move to space s2.
  h.ran.length = 0;
  byId.get("space-tab-t1")!.handlers["on_mouse_down:left"]({}, h.cx);
  byId.get("space-s2")!.handlers["on_mouse_move"]({}, h.cx);
  byId.get("space-s2")!.handlers["on_mouse_up:left"]({}, h.cx);
  expect(h.ran).toEqual([["tab.move", { id: "t1", space: "s2" }]]);

  // Drag tab t1 onto tab t2 within s1 -> tab.move to index 2.
  h.ran.length = 0;
  byId.get("space-tab-t1")!.handlers["on_mouse_down:left"]({}, h.cx);
  byId.get("space-tab-t2")!.handlers["on_mouse_up:left"]({}, h.cx);
  expect(h.ran).toEqual([["tab.move", { id: "t1", index: 2 }]]);

  // Drop dragged pane onto expanded tab t2 -> pane.move to tab t2 and clear pane.drag.
  h.ran.length = 0;
  h.sharedState["pane.drag"] = { pane: "p1", tab: "t1", space: "s1", machine: null };
  byId.get("space-tab-t2")!.handlers["on_mouse_up:left"]({}, h.cx);
  expect(h.sharedState["pane.drag"]).toBeNull();
  expect(h.ran).toEqual([["pane.move", { pane: "p1", tab: "t2" }]]);

  // Drop dragged pane onto space s2 -> pane.move to new tab in s2 and clear pane.drag.
  h.ran.length = 0;
  h.sharedState["pane.drag"] = { pane: "p1", tab: "t1", space: "s1", machine: null };
  byId.get("space-s2")!.handlers["on_mouse_up:left"]({}, h.cx);
  expect(h.sharedState["pane.drag"]).toBeNull();
  expect(h.ran).toEqual([["pane.move", { pane: "p1", tab: "new", space: "s2" }]]);
});

test("sheet-side agents list surfaces browser handoffs in priority and grouped modes", () => {
  const svgs: { path: string; color?: unknown }[] = [];
  const imgs: string[] = [];
  const ran: [string, unknown][] = [];
  let sortMode = "priority";
  const allSpaces = [{ id: "clankie-core", name: "wt-voice-review", named: false, tabs: [{ id: "t1", name: "Browser", named: false }] }];
  const allPanes = [
    { pane: "pb1", tab: "t1", space: "clankie-core", space_name: "wt-voice-review", mod: "native-browser", title: "GitHub", url: "https://github.com/login", icon: "mods/native-browser/sites/github.svg", icon_tint: true, handoff: { message: "Complete 2FA", requested_at: new Date().toISOString() } },
  ];
  const elFactory = () => makeElement(svgs, imgs).proxy;
  const bindings: Record<string, unknown> = {
    div: elFactory,
    h_flex: elFactory,
    svg: (path: string) => { svgs.push({ path }); return elFactory(); },
    image: (path: string) => { imgs.push(path); return elFactory(); },
    agents: () => [],
    terminals: () => [],
    panes: () => allPanes,
    focused: () => null,
    spaces: () => allSpaces,
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    run: (cmd: string, args: unknown) => ran.push([cmd, args]),
    shared: (key: string) => (key === "agents.sort" ? sortMode : null),
    setAgentOrder() {},
    window: () => ({ visible: true }),
    layoutOptions: () => ({ helpers: "show" }),
    localStorage: { getItem: () => null, setItem() {} },
  };
  const { AgentList } = new Function(...Object.keys(bindings), `${agentsSource}\nreturn { AgentList };`)(...Object.values(bindings));
  const cx = { notify() {}, spawn() {}, timer: { every() {}, after() {} } };
  const list = new AgentList(cx, false);
  const t = new Proxy({ blocked: "#e06c75", foreground: "#ffffff", muted: "#aaaaaa", dim: "#666666" } as Record<string, string>, {
    get: (target, prop: string) => target[prop] ?? "#000000",
  });

  // Priority mode: Needs you header + browser handoff row.
  let rows = list.rows(t, false);
  expect(rows[0].nodeId).toBe("agent-section-status-blocked");
  expect(rows[0].texts()).toContain("Needs you");
  expect(rows[1].nodeId).toBe("bh-pb1");
  expect(rows[1].texts().join(" ")).toContain("GitHub");
  expect(rows[1].texts().join(" ")).toContain("Complete 2FA");
  rows[1].handlers["on_click"]({}, cx);
  expect(ran).toEqual([["pane.focus", { pane: "pb1" }]]);

  // Grouped mode: cleaned Clankie space header + browser handoff row.
  sortMode = "grouped";
  rows = list.rows(t, false);
  expect(rows[0].nodeId).toBe("agent-section-space-clankie-core");
  expect(rows[0].texts()).toContain("core");
  expect(rows[1].nodeId).toBe("bh-pb1");
});

test("sheet-side scopes focusability to spaces and agents and supports vim nav while letting ctrl-` bubble", async () => {
  const manifest = JSON.parse(await readFile(new URL("../defaults/mods/sheet-side/mod.json", import.meta.url), "utf8"));
  expect(manifest.focusable).toBe(true);
  expect(manifest.focusable_parts).toEqual(["spaces", "agents"]);

  // Spaces: l expands tabs, second l steps into t1, j moves to t2, enter selects t2 + returns to pane, h returns + collapses, esc returns to pane, ctrl-` bubbles.
  const spaceSnapshot = [
    { id: "s1", name: "general", folder: "/a", active: true, tabs: [{ id: "t1", name: "one", active: true }, { id: "t2", name: "two" }] },
    { id: "s2", name: "api", folder: "/b", active: false, tabs: [{ id: "t3", name: "three" }] },
  ];
  const sh = spaceHarness({ spaces: spaceSnapshot });
  let stopped = 0;
  const scx = { ...sh.cx, stop_propagation() { stopped++; } };
  sh.list.rows(sh.t, false, spaceSnapshot, true);
  sh.list.focusInitial();
  expect(sh.list.cursor).toBe("space:s1");
  sh.list.handleKey({ key: "`", modifiers: { control: true } }, scx);
  expect(stopped).toBe(0);
  sh.list.handleKey({ key: "l" }, scx);
  expect(sh.list.open.has("s1")).toBe(true);
  sh.list.rows(sh.t, false, spaceSnapshot, true);
  sh.list.handleKey({ key: "l" }, scx);
  expect(sh.list.cursor).toBe("tab:t1");
  sh.list.handleKey({ key: "j" }, scx);
  expect(sh.list.cursor).toBe("tab:t2");
  sh.list.handleKey({ key: "enter" }, scx);
  expect(sh.ran).toEqual([["tab.select", { id: "t2" }], ["focus.cycle", { direction: "pane" }]]);
  sh.ran.length = 0;
  sh.list.handleKey({ key: "h" }, scx);
  expect(sh.list.cursor).toBe("space:s1");
  sh.list.handleKey({ key: "h" }, scx);
  expect(sh.list.open.has("s1")).toBe(false);
  sh.list.rows(sh.t, false, spaceSnapshot, true);
  sh.list.handleKey({ key: "j" }, scx);
  expect(sh.list.cursor).toBe("space:s2");
  sh.list.handleKey({ key: "escape" }, scx);
  expect(sh.ran).toEqual([["focus.cycle", { direction: "pane" }]]);

  // Agents: handoff + agent + sub-agent nav, l/h fold helpers, enter activates + returns to pane, ctrl-` bubbles.
  const svgs: { path: string; color?: unknown }[] = [];
  const imgs: string[] = [];
  const ran: [string, unknown][] = [];
  const storage = new Map<string, string>();
  const program = { name: "Claude", key: "claude", agent: true };
  const agentSnapshot = [
    { address: "t1", pane: "p1", tab: "t1", space: "s1", space_name: "general", program, title: "Task 1", status: "working", seq: 1, pinned: false },
  ];
  const termSnapshot = [
    { address: "t1", parent: null, state: "live", status: "working", program, labels: {} },
    { address: "t2", parent: "t1", state: "live", status: "working", program, labels: {} },
  ];
  const handoffPane = { pane: "pb1", tab: "t2", space: "s1", space_name: "general", mod: "native-browser", title: "Stripe", url: "https://stripe.com", handoff: { message: "Sign in", requested_at: new Date().toISOString() } };
  const elFactory = () => makeElement(svgs, imgs).proxy;
  const bindings: Record<string, unknown> = {
    div: elFactory,
    h_flex: elFactory,
    svg: (path: string) => { svgs.push({ path }); return elFactory(); },
    image: (path: string) => { imgs.push(path); return elFactory(); },
    agents: () => agentSnapshot,
    terminals: () => termSnapshot,
    panes: () => [{ tab: "t1", terminal: "t1", program, title: "Task 1" }, handoffPane],
    focused: () => ({ block: "agents", agent: "t1" }),
    spaces: () => spaceSnapshot,
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    run: (cmd: string, args: unknown) => ran.push([cmd, args]),
    shared: () => "priority",
    setAgentOrder() {},
    window: () => ({ visible: true }),
    layoutOptions: () => ({ helpers: "show" }),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
  };
  const { AgentList } = new Function(...Object.keys(bindings), `${agentsSource}\nreturn { AgentList };`)(...Object.values(bindings));
  stopped = 0;
  const acx = { notify() {}, stop_propagation() { stopped++; }, spawn(fn: any) { fn({ notify() {} }); }, timer: { every() {}, after() {} } };
  const scroll = { scroll_to_item() {} };
  const agentList = new AgentList(acx, false);
  const t = new Proxy({ blocked: "#e06c75", accent: "#61afef", foreground: "#ffffff", muted: "#aaaaaa", dim: "#666666" } as Record<string, string>, {
    get: (target, prop: string) => target[prop] ?? "#000000",
  });
  agentList.rows(t, false, undefined, undefined, true);
  agentList.focusInitial(scroll);
  expect(agentList.cursor).toBe("ag:t1");
  agentList.handleKey({ key: "`", modifiers: { control: true } }, acx, scroll);
  expect(stopped).toBe(0);
  agentList.handleKey({ key: "l" }, acx, scroll);
  expect(agentList.cursor).toBe("sub:t2");
  agentList.handleKey({ key: "h" }, acx, scroll);
  expect(agentList.cursor).toBe("ag:t1");
  agentList.handleKey({ key: "h" }, acx, scroll);
  expect(JSON.parse(storage.get("helpers.folded")!)).toEqual({ t1: true });
  agentList.handleKey({ key: "g" }, acx, scroll);
  expect(agentList.cursor).toBe("grp:status-blocked");
  agentList.handleKey({ key: "j" }, acx, scroll);
  expect(agentList.cursor).toBe("bh:pb1");
  agentList.handleKey({ key: "enter" }, acx, scroll);
  expect(ran).toEqual([["pane.focus", { pane: "pb1" }], ["focus.cycle", { direction: "pane" }]]);
  ran.length = 0;
  agentList.handleKey({ key: "escape" }, acx, scroll);
  expect(ran).toEqual([["focus.cycle", { direction: "pane" }]]);
});
