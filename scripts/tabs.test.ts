import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFile } from "node:fs/promises";

// Exercise the shipped tab bars without a window or a core.
type Handler = (event: unknown) => void;
class Element {
  nodes: Element[] = [];
  calls: Record<string, unknown[]> = {};
  findById(id: string): Element | undefined {
    if (this.calls.id?.[0] === id) return this;
    for (const child of this.nodes) {
      const found = child?.findById?.(id);
      if (found) return found;
    }
  }
  constructor() {
    const proxy: Element = new Proxy(this, {
      get: (target, key: string) => key in target ? Reflect.get(target, key) : (...args: unknown[]) => {
        if (key === "child") target.nodes.push(args[0] as Element);
        else if (key === "children") target.nodes.push(...(args[0] as Element[]));
        else if (key === "when") { if (args[0]) (args[1] as (el: Element) => void)(proxy); }
        else target.calls[key] = args;
        return proxy;
      },
    });
    return proxy;
  }
}
const source = await readFile(new URL("../defaults/mods/tabs/main.js", import.meta.url), "utf8");
const element = () => new Element();
const commands: string[] = [];
const store: Record<string, string> = {};
const values: Record<string, unknown> = {
  View: class {}, div: element, svg: element, image: element, h_flex: element,
  ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
  spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "a" }, { id: "t2", name: "b", active: true }, { id: "t3", name: "c" }] }],
  panes: () => [], run(command: string) { commands.push(command); }, openOverlay() {}, theme: () => ({}),
  window: () => null, shared: () => null, setShared() {}, layout: () => null, settings: () => ({ zoom: 1 }),
  localStorage: { getItem: (key: string) => store[key] ?? null, setItem(key: string, value: string) { store[key] = value; } },
};
const Tabs = new Function(...Object.keys(values), source.replace(/^import .*;\n/gm, "").replace("export default class Tabs", "return class Tabs"))(...Object.values(values));

let now = 1_000_000;
function wheel() {
  const view = new Tabs();
  view.init();
  // The mod is plain JS: its handler's shape is the documented ScrollWheelEvent listener.
  const handler = (view.render() as Element).calls.on_scroll_wheel[0] as Handler;
  return (y: number, touch_phase = "moved", lines?: number, ms = 8) => {
    now += ms;
    setSystemTime(new Date(now));
    handler({ delta: { x: 0, y }, delta_lines: lines === undefined ? undefined : { x: 0, y: lines }, touch_phase });
  };
}
beforeEach(() => { commands.length = 0; });
// Bun runs every test file in one process: give the later ones the real clock.
afterAll(() => setSystemTime());

test("a short touchpad swipe switches one tab", () => {
  const send = wheel();
  for (let i = 0; i < 12; i++) send(-6);
  expect(commands).toEqual(["tab.next"]);
});

test("a nudge below the threshold switches nothing", () => {
  const send = wheel();
  for (let i = 0; i < 3; i++) send(-5);
  expect(commands).toEqual([]);
});

test("each notch of a smooth-scrolling mouse switches one tab", () => {
  const send = wheel();
  // macOS smooths one notch into about 28 events of 1 px.
  for (let i = 0; i < 28; i++) send(-1, "moved", undefined, 10);
  send(-1, "moved", undefined, 700);
  for (let i = 0; i < 27; i++) send(-1, "moved", undefined, 10);
  expect(commands).toEqual(["tab.next", "tab.next"]);
});

test("a long swipe keeps switching, a tab per 60 px", () => {
  const send = wheel();
  // 20 px for the first tab, then 60 px each: 400 px is seven tabs.
  for (let i = 0; i < 40; i++) send(10, "moved", undefined, 40);
  expect(commands).toEqual(Array(7).fill("tab.prev"));
});

test("a fast flick shows each tab it passes for at least 100 ms", () => {
  const send = wheel();
  // 1200 px within 240 ms: enough for twenty tabs, time for three.
  for (let i = 0; i < 30; i++) send(-40);
  expect(commands).toEqual(["tab.next", "tab.next", "tab.next"]);
});

test("a pause or a turn starts a new gesture", () => {
  const send = wheel();
  for (let i = 0; i < 12; i++) send(-6);
  send(-30, "moved", undefined, 400);
  for (let i = 0; i < 4; i++) send(-5);
  for (let i = 0; i < 12; i++) send(6, "moved", undefined, 20);
  expect(commands).toEqual(["tab.next", "tab.next", "tab.prev"]);
});

test("each wheel notch switches one tab", () => {
  const send = wheel();
  send(-20, "moved", -1);
  send(-20, "moved", -1);
  send(2, "moved", 0.1);
  expect(commands).toEqual(["tab.next", "tab.next", "tab.prev"]);
});

const label = new Function("View", `${source.replace(/^import .*;\n/gm, "").replace("export default class Tabs", "class Tabs")}; return label;`)(class {});

const claude = { program: { name: "Claude Code", key: "claude", agent: true }, title: "my-task" };

test("opening an agent from the + menu leaves the tab label free to follow the shell and the next agent", async () => {
  const menuSource = await readFile(new URL("../defaults/mods/new-menu/main.js", import.meta.url), "utf8");
  const launches: { name?: string; space: string; argv: string[] }[] = [];
  const globals = {
    ...values, v_flex: element, keys: () => [], props: () => ({}), closeOverlay() {},
    run(command: string, args: typeof launches[number]) {
      expect(command).toBe("tab.new");
      launches.push(args);
    },
  };
  const Menu = new Function(...Object.keys(globals), menuSource.replace(/^import .*;\n/gm, "").replace("export default class NewMenu", "return class NewMenu"))(...Object.values(globals));
  const menu = new Menu();
  menu.agents = [{ ...claude.program, run: ["claude"], installed: true }];
  const root: Element = menu.render();
  (root.findById("claude")!.calls.on_click[0] as () => void)();
  (root.calls.on_key_down[0] as Handler)({ key: "1", modifiers: {} });

  expect(launches).toHaveLength(2);
  for (const launch of launches) {
    expect(launch.space).toBe("s1");
    expect(launch.argv).toEqual(["claude"]);
    const tab = { name: launch.name || "2", named: Boolean(launch.name) };
    expect(label(tab, { program: claude.program })).toBe("Claude Code");
    expect(label(tab, { program: { name: "bash" } })).toBe("bash");
    expect(label(tab, { program: { key: "codex", name: "Codex", agent: true } })).toBe("Codex");
  }
});

test("a tab Herdr named after its agent follows the agent's session title", () => {
  expect(label({ name: "Claude Code", named: true }, claude)).toBe("my-task");
  expect(label({ name: "", named: false }, claude)).toBe("my-task");
  expect(label({ name: "", named: false }, { ...claude, title: "✦ [web] login" })).toBe("[web] login");
  expect(label({ name: "Claude Code", named: true }, { ...claude, title: "renamed-task" })).toBe("renamed-task");
});

test("an empty OSC title published as the terminal address keeps the program label", () => {
  for (const terminal of ["t2", "remote/t2"]) {
    const lead = { ...claude, terminal, title: terminal };
    expect(label({ name: "2", named: false }, lead)).toBe("Claude Code");
    expect(label({ name: "Claude Code", named: true }, lead)).toBe("Claude Code");
    expect(label({ name: "fix login", named: true }, lead)).toBe("fix login");
    expect(label({ name: "2", named: false }, { ...lead, title: "renamed-task" })).toBe("renamed-task");
  }
});

test("a name the person gave stays", () => {
  expect(label({ name: "fix login", named: true }, claude)).toBe("fix login");
});

test("a title that says nothing new keeps the tab's own name", () => {
  expect(label({ name: "Claude Code", named: true }, { ...claude, title: "Claude Code" })).toBe("Claude Code");
  expect(label({ name: "Claude Code", named: true }, { ...claude, title: "me@build-box" })).toBe("Claude Code");
  expect(label({ name: "", named: false }, { ...claude, title: "" })).toBe("Claude Code");
  expect(label({ name: "", named: false }, { ...claude, title: "~/src/api" })).toBe("Claude Code");
  expect(label({ name: "", named: false }, { ...claude, title: "✦ /tmp" })).toBe("Claude Code");
});

test("a shell's title never replaces its tab's name", () => {
  const shell = { program: { name: "zsh", key: "zsh" }, title: "vim notes.md" };
  expect(label({ name: "", named: false }, shell)).toBe("zsh");
  expect(label({ name: "notes", named: true }, shell)).toBe("notes");
  expect(label({ name: "", named: false }, undefined)).toBe("Terminal");
});

test("an unnamed browser tab uses its page title or url host, while a manual name stays", () => {
  expect(label({ name: "", named: false }, { mod: "native-browser", title: "Linear", url: "https://linear.app/vibes" })).toBe("Linear");
  expect(label({ name: "", named: false }, { mod: "native-browser", title: "native-browser", url: "https://www.github.com/Volpestyle" })).toBe("github.com");
  expect(label({ name: "", named: false }, { mod: "native-browser", title: "", url: "http://localhost:3000/app" })).toBe("localhost:3000");
  expect(label({ name: "", named: false }, { mod: "native-browser", title: "", url: "about:blank" })).toBe("Browser");
  expect(label({ name: "Docs", named: true }, { mod: "native-browser", title: "Linear", url: "https://linear.app" })).toBe("Docs");
});

test("a browser tab renders multicolor images, brand-tinted svgs, and globe fallbacks", () => {
  const svgs: { path: string; color?: unknown }[] = [];
  const imgs: string[] = [];
  const view = new (new Function(...Object.keys(values), source.replace(/^import .*;\n/gm, "").replace("export default class Tabs", "return class Tabs"))(
    ...Object.entries(values).map(([k, v]) =>
      k === "svg" ? (path: string) => { const el = element(); svgs.push({ path, get color() { return el.calls.text_color?.[0]; } }); return el; }
      : k === "image" ? (path: string) => { imgs.push(path); return element(); }
      : k === "panes" ? () => [
        { pane: "p1", tab: "t1", mod: "native-browser", icon: "mods/native-browser/sites/linear.svg", icon_tint: true, icon_color: "#5E6AD2" },
        { pane: "p2", tab: "t2", mod: "native-browser", icon: "mods/native-browser/sites/gitlab.svg", icon_tint: false, icon_color: null },
        { pane: "p3", tab: "t3", mod: "native-browser" },
      ]
      : v,
    ),
  ))();
  view.init();
  view.render();
  expect(svgs.find(s => s.path === "mods/native-browser/sites/linear.svg")?.color).toBe("#5E6AD2");
  expect(imgs).toContain("mods/native-browser/sites/gitlab.svg");
  expect(svgs.some(s => s.path === "mods/native-browser/browser.svg")).toBe(true);
});

test("a browser tab with an active handoff shows the blocked attention dot", () => {
  const view = new (new Function(...Object.keys(values), source.replace(/^import .*;\n/gm, "").replace("export default class Tabs", "return class Tabs"))(
    ...Object.entries(values).map(([k, v]) =>
      k === "theme" ? () => ({ blocked: "#e06c75", done: "#98c379" })
      : k === "panes" ? () => [
        { pane: "p1", tab: "t1", mod: "native-browser", handoff: { message: "Sign in", requested_at: "2026-12-15T22:00:00Z" } },
      ]
      : v,
    ),
  ))();
  view.init();
  const root = view.render() as Element;
  const tab1 = root.findById("tab-t1")!;
  const tab2 = root.findById("tab-t2")!;
  expect(tab1.nodes.some(n => n?.calls?.bg?.[0] === "#e06c75")).toBe(true);
  expect(tab2.nodes.some(n => n?.calls?.bg?.[0] === "#e06c75")).toBe(false);
});

test("dropping a dragged pane onto another tab or + runs pane.move and clears pane.drag", () => {
  const ran: [string, unknown][] = [];
  let drag: unknown = { pane: "p1", tab: "t1", space: "s1", machine: null };
  const byId = new Map<string, Element>();
  const tracked = () => {
    const el = element();
    const orig = new Proxy(el, {
      get: (target, key: string) => key === "id" ? (id: string) => { target.calls.id = [id]; byId.set(id, target); return orig; } : (target as any)[key],
    });
    return orig;
  };
  const view = new (new Function(...Object.keys(values), source.replace(/^import .*;\n/gm, "").replace("export default class Tabs", "return class Tabs"))(
    ...Object.entries(values).map(([k, v]) =>
      k === "div" || k === "h_flex" ? tracked
      : k === "panes" ? () => [{ pane: "p1", tab: "t1" }, { pane: "p2", tab: "t1" }]
      : k === "shared" ? (key: string) => (key === "pane.drag" ? drag : null)
      : k === "setShared" ? (key: string, val: unknown) => { if (key === "pane.drag") drag = val; }
      : k === "run" ? (cmd: string, args: unknown) => ran.push([cmd, args])
      : v,
    ),
  ))();
  view.init();
  view.render();
  (byId.get("tab-t2")!.calls.on_mouse_up[1] as any)({}, { stop_propagation() {} });
  expect(drag).toBeNull();
  expect(ran).toEqual([["pane.move", { pane: "p1", tab: "t2" }]]);

  ran.length = 0;
  drag = { pane: "p1", tab: "t1", space: "s1", machine: null };
  view.render();
  (byId.get("tab-new")!.calls.on_mouse_up[1] as any)({}, { stop_propagation() {} });
  expect(drag).toBeNull();
  expect(ran).toEqual([["pane.move", { pane: "p1", tab: "new", space: "s1" }]]);
});

const sheetSource = await readFile(new URL("../defaults/mods/sheet-tabs/main.js", import.meta.url), "utf8");

function sheetTabs(tabIds: string[], hidden?: string[]) {
  let ids = tabIds;
  const viewport = { width: 0, x: 0 };
  const scrolledTo: number[] = [];
  const picked: string[] = [];
  const overlays: string[][] = [];
  const scroll = {
    scroll_to_item: (index: number) => scrolledTo.push(index),
    offset: () => ({ x: viewport.x }),
    viewport_size: () => ({ width: viewport.width }),
  };
  const path = { move_to: () => path, line_to: () => path, close: () => path, build() {} };
  const globals = {
    ...values, v_flex: element,
    spaces: () => ids.length ? [{ active: true, tabs: ids.map(id => ({ id, named: true, name: id })) }] : [],
    props: () => ({ hidden }), closeOverlay() {},
    run: (_command: string, { id }: { id: string }) => picked.push(id),
    openOverlay: ({ props }: { props: { hidden: string[] } }) => overlays.push(props.hidden),
    ScrollHandle: { new: () => scroll },
    PathBuilder: { fill: () => path }, Background: { linear_gradient() {} },
    globalThis: { window: { paint_path: element } },
    SIDEBAR: { id: "sidebar" }, findNode: () => null, rememberWidth() {}, sidebarMode: () => "rail",
  };
  const SheetTabs = new Function(...Object.keys(globals), sheetSource.replace(/^import .*;\n/gm, "").replace("export default class Tabs", "return class Tabs"))(...Object.values(globals));
  const view = new SheetTabs();
  const pending = new Set<() => void>();
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {}, stop_propagation() {},
    timer: { after(_ms: number, callback: (context: unknown) => void) {
      const fire = () => { pending.delete(fire); callback(cx); };
      pending.add(fire);
      return { cancel: () => pending.delete(fire) };
    } },
  };
  view.init(undefined, cx);
  return {
    render: (tabs = ids): Element => { ids = tabs; return view.render(cx); },
    measureOnce: () => { for (const fire of [...pending]) fire(); },
    pending, cx, viewport, scroll, scrolledTo, picked, overlays,
  };
}

test("closing and moving tabs keeps overflow counts and popup targets tied to each tab", () => {
  const sheet = sheetTabs(["a", "b", "c", "d"]);
  const size = (root: Element, id: string, width: number) => {
    const handler = root.findById(id)!.calls.on_size_change[0] as (size: { width: number }, cx: unknown) => void;
    handler({ width }, sheet.cx);
  };
  const clickMore = (root: Element, side: string, count: number) => {
    const button = root.findById(`more-${side}`)!;
    expect(button.calls.accessibility_label).toEqual([`${count} more tabs`]);
    (button.calls.on_click[0] as () => void)();
  };
  const root = sheet.render();
  for (const [id, width] of [["a", 90], ["b", 70], ["c", 25], ["d", 35]] as const) size(root, `tab-slot-${id}`, width);
  Object.assign(sheet.viewport, { x: 120, width: 100 });
  sheet.measureOnce();
  clickMore(sheet.render(), "left", 2);
  expect(sheet.overlays.at(-1)).toEqual(["b", "a"]);

  sheet.render(["b", "c", "d"]);
  sheet.viewport.x = 30;
  sheet.measureOnce();
  const closed = sheet.render();
  expect(closed.findById("more-right")).toBeUndefined();
  clickMore(closed, "left", 1);
  expect(sheet.overlays.at(-1)).toEqual(["b"]);

  sheet.render(["b", "d", "c"]);
  sheet.viewport.x = 0;
  sheet.measureOnce();
  const moved = sheet.render();
  expect(moved.findById("more-left")).toBeUndefined();
  clickMore(moved, "right", 2);
  expect(sheet.overlays.at(-1)).toEqual(["d", "c"]);
});

test("an empty or collapsed strip leaves no retry timer and measures again when laid out", () => {
  const sheet = sheetTabs([]);
  const resize = (root: Element, width: number) => {
    const handler = root.findById("tab-scroll")!.calls.on_size_change[0] as (size: { width: number }, cx: unknown) => void;
    handler({ width }, sheet.cx);
  };
  resize(sheet.render(), 0);
  expect(sheet.pending.size).toBe(0);

  const collapsed = sheet.render(["a"]);
  expect(sheet.pending.size).toBe(1);
  sheet.measureOnce();
  expect(sheet.pending.size).toBe(0);

  const tabResized = collapsed.findById("tab-slot-a")!.calls.on_size_change[0] as (size: { width: number }, cx: unknown) => void;
  tabResized({ width: 100 }, sheet.cx);
  sheet.viewport.width = 50;
  resize(collapsed, 50);
  sheet.measureOnce();
  expect(sheet.render().findById("more-right")).toBeDefined();

  resize(sheet.render(), 30);
  expect(sheet.pending.size).toBe(1);
  sheet.render([]);
  expect(sheet.pending.size).toBe(0);
});

test("a long overflow menu scrolls to the keyboard selection in both directions", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `tab-${i}`);
  const sheet = sheetTabs(ids, ids);
  const root = sheet.render();
  expect(root.calls.track_scroll).toEqual([sheet.scroll]);
  const press = root.calls.on_key_down[0] as (event: { key: string }, cx: unknown) => void;
  for (const key of ["up", "down", "down", "up", "up", "enter"]) press({ key }, sheet.cx);
  expect(sheet.scrolledTo).toEqual([11, 0, 1, 0, 11]);
  expect(sheet.picked).toEqual(["tab-11"]);
});

function sheetTabsCustom(overrides: Record<string, unknown>, hidden?: string[]) {
  const scroll = { scroll_to_item() {}, offset: () => ({ x: 0 }), viewport_size: () => ({ width: 400 }) };
  const path = { move_to: () => path, line_to: () => path, close: () => path, build() {} };
  const globals: Record<string, unknown> = {
    ...values, v_flex: element,
    props: () => ({ hidden }), closeOverlay() {},
    ScrollHandle: { new: () => scroll },
    PathBuilder: { fill: () => path }, Background: { linear_gradient() {} },
    globalThis: { window: { paint_path: element } },
    SIDEBAR: { id: "sidebar" }, findNode: () => null, rememberWidth() {}, sidebarMode: () => "rail",
    ...overrides,
  };
  const SheetTabs = new Function(...Object.keys(globals), sheetSource.replace(/^import .*;\n/gm, "").replace("export default class Tabs", "return class Tabs"))(...Object.values(globals));
  const view = new SheetTabs();
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {}, stop_propagation() {},
    timer: { after: () => ({ cancel() {} }) },
  };
  view.init(undefined, cx);
  return { view, cx };
}

test("sheet-tabs renders browser titles, multicolor/tinted/globe icons, and handoff dots in strip and overflow menu", () => {
  const svgs: { path: string; color?: unknown }[] = [];
  const imgs: string[] = [];
  const browserTabs = [
    { id: "t1", name: "", named: false, active: true },
    { id: "t2", name: "", named: false },
    { id: "t3", name: "Docs", named: true },
  ];
  const browserPanes = [
    { pane: "p1", tab: "t1", mod: "native-browser", title: "Linear", url: "https://linear.app/vibes", icon: "mods/native-browser/sites/linear.svg", icon_tint: true, icon_color: "#5E6AD2", handoff: { message: "Sign in" } },
    { pane: "p2", tab: "t2", mod: "native-browser", title: "native-browser", url: "https://www.gitlab.com/team", icon: "mods/native-browser/sites/gitlab.svg", icon_tint: false, icon_color: null },
    { pane: "p3", tab: "t3", mod: "native-browser", title: "Ignored", url: "about:blank" },
  ];
  const overrides = {
    spaces: () => [{ id: "s1", active: true, tabs: browserTabs }],
    panes: () => browserPanes,
    theme: () => ({ blocked: "#e06c75", done: "#98c379", foreground: "#ffffff", muted: "#888888" }),
    svg: (path: string) => { const el = element(); svgs.push({ path, get color() { return el.calls.text_color?.[0]; } }); return el; },
    image: (path: string) => { imgs.push(path); return element(); },
  };
  const { view, cx } = sheetTabsCustom(overrides);
  const root = view.render(cx) as Element;
  expect(svgs.find(s => s.path === "mods/native-browser/sites/linear.svg")?.color).toBe("#5E6AD2");
  expect(imgs).toContain("mods/native-browser/sites/gitlab.svg");
  expect(svgs.some(s => s.path === "mods/native-browser/browser.svg")).toBe(true);
  const tab1 = root.findById("tab-t1")!;
  const tab2 = root.findById("tab-t2")!;
  const tab3 = root.findById("tab-t3")!;
  expect(JSON.stringify(tab1.nodes)).toContain("Linear");
  expect(JSON.stringify(tab2.nodes)).toContain("gitlab.com");
  expect(JSON.stringify(tab3.nodes)).toContain("Docs");
  expect(tab1.nodes.some(n => n?.calls?.bg?.[0] === "#e06c75")).toBe(true);
  expect(tab2.nodes.some(n => n?.calls?.bg?.[0] === "#e06c75")).toBe(false);

  // Overflow popup also carries browser icons, titles, and handoff dots.
  svgs.length = 0; imgs.length = 0;
  const menu = sheetTabsCustom(overrides, ["t1", "t2", "t3"]);
  const menuRoot = menu.view.render(menu.cx) as Element;
  expect(svgs.find(s => s.path === "mods/native-browser/sites/linear.svg")?.color).toBe("#5E6AD2");
  expect(imgs).toContain("mods/native-browser/sites/gitlab.svg");
  expect(svgs.some(s => s.path === "mods/native-browser/browser.svg")).toBe(true);
  expect(menuRoot.findById("hidden-tab-t1")!.nodes.some(n => n?.calls?.bg?.[0] === "#e06c75")).toBe(true);
  expect(menuRoot.findById("hidden-tab-t2")!.nodes.some(n => n?.calls?.bg?.[0] === "#e06c75")).toBe(false);
});

test("dropping a dragged pane onto another sheet-tab or + runs pane.move and clears pane.drag", () => {
  const ran: [string, unknown][] = [];
  let drag: unknown = { pane: "p1", tab: "t1", space: "s1", machine: null };
  const { view, cx } = sheetTabsCustom({
    panes: () => [{ pane: "p1", tab: "t1" }, { pane: "p2", tab: "t1" }],
    shared: (key: string) => (key === "pane.drag" ? drag : null),
    setShared: (key: string, val: unknown) => { if (key === "pane.drag") drag = val; },
    run: (cmd: string, args: unknown) => ran.push([cmd, args]),
  });
  let root = view.render(cx) as Element;
  (root.findById("tab-t2")!.calls.on_mouse_up[1] as any)({}, { stop_propagation() {} });
  expect(drag).toBeNull();
  expect(ran).toEqual([["pane.move", { pane: "p1", tab: "t2" }]]);

  ran.length = 0;
  drag = { pane: "p1", tab: "t1", space: "s1", machine: null };
  root = view.render(cx) as Element;
  (root.findById("tab-new")!.calls.on_mouse_up[1] as any)({}, { stop_propagation() {} });
  expect(drag).toBeNull();
  expect(ran).toEqual([["pane.move", { pane: "p1", tab: "new", space: "s1" }]]);
});
