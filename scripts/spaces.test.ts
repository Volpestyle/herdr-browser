import { test, expect, spyOn } from "bun:test";
import { readFile } from "node:fs/promises";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const source = (await readFile(new URL("../defaults/mods/spaces/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace("export default class Spaces", "class Spaces").replace(/^export /gm, "");

type Space = { id: string; name: string; folder: string; machine?: string | null; active?: boolean };
function harness(replies: unknown[] = [], storage = new Map<string, string>(), snapshot: Space[] = [], execGit?: (...args: any[]) => Promise<unknown>, watch?: (repo: string) => Promise<string[]>) {
  const calls: string[][] = [];
  const tasks: Promise<unknown>[] = [];
  const availability = [{ name: null as string | null, layout: "ready" }];
  const moves: { id: string; index: number }[] = [];
  const handlers: Record<string, (...args: any[]) => void> = {};
  const env = { layout: null as unknown };
  // The list's scroll position: the requests the view makes are what the sidebar would scroll by.
  const ScrollHandle = { new: () => ({ calls: [] as number[], scroll_to_item(index: number) { this.calls.push(index); } }) };
  const theme = () => new Proxy({}, { get: () => "#000000" });
  const tracked: unknown[] = [];
  const labels: string[] = [];
  const element: any = new Proxy({}, { get: (_, method) => (...args: any[]) => {
    if (String(method).startsWith("on_")) handlers[String(method)] = args.at(-1);
    if (method === "track_scroll") tracked.push(args[0]);
    if (method === "when" && args[0]) args[1](element);
    if (method === "child" && typeof args[0] === "string") labels.push(args[0]);
    return element;
  } });
  const Spaces = new Function("View", "hc", "localStorage", "spaces", "panes", "run", "v_flex", "h_flex", "div", "svg", "shared", "machines", "exec", "window", "watchFolder", "ScrollHandle", "theme", "layout", "setShared", `${source}; return Spaces;`)(
    class {},
    async (args: string[]) => {
      calls.push(args);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply ?? { code: 0, stdout: "{}", stderr: "" };
    },
    { setItem(key: string, value: string) { storage.set(key, value); }, getItem(key: string) { return storage.get(key) ?? null; } },
    () => snapshot, () => [],
    (name: string, args: { id: string; index: number }) => {
      expect(name).toBe("space.move");
      moves.push(args);
    },
    ...Array(4).fill(() => element), () => null, () => availability, execGit, () => ({ active: true }), watch,
    ScrollHandle, theme, () => env.layout, () => {},
  );
  const view = new Spaces();
  view.reconnecting = {};
  view.folded = new Set(["cloud"]);
  view.open = new Set();
  view.refreshMachines = () => {};
  const cx = { timer: { every() {} }, notify() {}, spawn(fn: (cx: unknown) => Promise<unknown>) { tasks.push(fn(cx)); } };
  return { view, calls, tasks, cx, storage, moves, handlers, snapshot, availability, env, tracked, labels };
}

test("git grouping reads refs for normal, detached, unborn and bare worktrees", async () => {
  // Git answers with real paths, and the temp folder is behind a link on macOS (/var -> /private/var).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "herdr-spaces-")));
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" } });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const execGit = async (_command: string, args: string[], { cwd }: { cwd: string }) => {
    const result = Bun.spawnSync(["git", ...args], { cwd });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const h = harness([], new Map(), [], execGit);
  Object.assign(h.view, { git: {}, checked: {}, unsure: new Set() });
  h.view.watch = () => {};
  const check = async (folder: string) => {
    const key = JSON.stringify([null, folder]);
    await h.view.check(key, h.cx);
    return h.view.git[key];
  };
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    expect(await check(repo)).toMatchObject({ branch: "main", ahead: 0, behind: 0, linked: false });
    git(repo, "commit", "--allow-empty", "-m", "base");
    git(repo, "branch", "upstream");
    git(repo, "branch", "--set-upstream-to=upstream");
    git(repo, "commit", "--allow-empty", "-m", "ahead");
    git(repo, "checkout", "upstream");
    git(repo, "commit", "--allow-empty", "-m", "behind");
    git(repo, "checkout", "main");
    git(repo, "tag", "main");
    expect(await check(repo)).toMatchObject({ name: "repo", branch: "main", ahead: 1, behind: 1, linked: false });
    const tree = join(root, "tree");
    git(repo, "worktree", "add", "-b", "topic", tree);
    expect(await check(tree)).toMatchObject({ branch: "topic", ahead: 0, behind: 0, linked: true, repo: JSON.stringify([null, join(repo, ".git")]) });
    git(tree, "checkout", "--detach");
    expect(await check(tree)).toMatchObject({ branch: "(detached)", ahead: 0, behind: 0 });
    expect(await check(root)).toBeNull();
    expect(h.view.unsure.has(JSON.stringify([null, root]))).toBe(false);
    const bare = join(root, "bare.git"), bareTree = join(root, "bare-tree");
    git(root, "clone", "--bare", repo, bare);
    expect(await check(bare)).toBeNull();
    git(bare, "worktree", "add", "-b", "bare-topic", bareTree);
    expect(await check(bareTree)).toMatchObject({ name: "bare", branch: "bare-topic", linked: true, repo: JSON.stringify([null, bare]) });
    // A bare repo hidden beside its worktrees (<project>/.bare) is named after its project.
    const project = join(root, "project"), hidden = join(project, ".bare"), projectTree = join(project, "topic");
    git(root, "clone", "--bare", repo, hidden);
    git(hidden, "worktree", "add", "-b", "project-topic", projectTree);
    expect(await check(projectTree)).toMatchObject({ name: "project", branch: "project-topic", linked: true, repo: JSON.stringify([null, hidden]) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["--show-toplevel", "--git-common-dir"])("a failed %s keeps worktrees nested until git can answer again", async (failedRead) => {
  let failure: string | null = null;
  const snapshot = [{ id: "main", name: "main", folder: "/repo" }, { id: "tree", name: "tree", folder: "/tree" }];
  const h = harness([], new Map(), snapshot, async (_command: string, args: string[], { cwd }: { cwd: string }) => {
    if (cwd === "/repo" && args.includes(failedRead) && failure) return { code: 128, stdout: "", stderr: failure };
    const stdout = args.includes("--show-toplevel") ? cwd + "\n"
      : args.includes("--git-common-dir") ? "/repo/.git\n"
      : args[0] === "symbolic-ref" ? "refs/heads/main\n" : "0 0\n";
    return { code: 0, stdout, stderr: "" };
  });
  h.view.init({}, h.cx);
  h.view.watch = () => {};
  const main = JSON.stringify([null, "/repo"]);
  const tree = JSON.stringify([null, "/tree"]);
  await h.view.check(main, h.cx);
  await h.view.check(tree, h.cx);
  const nesting = () => h.view.ordered().map((r: any) => [r.w.id, r.tree]);
  expect(nesting()).toEqual([["main", null], ["tree", "└─"]]);
  const cached = h.view.git[main];

  failure = "fatal: unable to create thread: Too many open files";
  await h.view.check(main, h.cx);
  expect(nesting()).toEqual([["main", null], ["tree", "└─"]]);
  expect(h.view.git[main]).toBe(cached);
  expect(h.view.unsure.has(main)).toBe(true);
  expect(h.view.due(Date.now() + 60001, snapshot, []).has(main)).toBe(true);

  failure = null;
  await h.view.check(main, h.cx);
  expect(h.view.unsure.has(main)).toBe(false);
  expect(nesting()).toEqual([["main", null], ["tree", "└─"]]);

  failure = "fatal: not a git repository (or any of the parent directories): .git";
  await h.view.check(main, h.cx);
  expect(h.view.git[main]).toBeNull();
  expect(h.view.unsure.has(main)).toBe(false);
  expect(nesting()).toEqual([["main", null], ["tree", null]]);
});

test("closing spaces forgets old git state but keeps a shown worktree", () => {
  const h = harness();
  Object.assign(h.view, { git: {}, checked: {}, unsure: new Set(), watching: new Map(), at: {}, busy: {}, ready: {} });
  const key = (folder: string) => JSON.stringify([null, folder]);
  for (let i = 0; i < 75; i++) {
    const folder = "/repo-" + i, repo = folder + "/.git";
    h.view.git[key(folder)] = { repo: key(repo) };
    h.view.checked[key(folder)] = 1;
    h.view.unsure.add(key(folder));
    h.view.due(100, [{ id: "current", folder }], []);
    expect(Object.keys(h.view.git)).toEqual([key(folder)]);
    expect([...h.view.unsure]).toEqual([key(folder)]);
    expect(Object.keys(h.view.checked)).toEqual([key(folder)]);
  }
  const repo = "/repo-74/.git";
  h.view.git[key("/worktree")] = { repo: key(repo) };
  h.view.due(100, [{ id: "tree", folder: "/worktree" }], []);
  h.view.due(100, [], []);
  expect(h.view.git).toEqual({});
  expect(h.view.checked).toEqual({});
  expect(h.view.unsure.size).toBe(0);
  expect(h.view.watching.size).toBe(0);
});

test("closing 75 quiet repos cancels each watch, preserving a shown worktree and reopened watch", async () => {
  const pending = new Set<Promise<string[]>>();
  let cancelled = 0;
  const h = harness([], new Map(), [], undefined, () => {
    let settle!: (paths: string[]) => void;
    const promise = Object.assign(new Promise<string[]>(resolve => { settle = resolve; }), {
      cancel() { if (pending.delete(promise)) { cancelled++; settle([]); } },
    });
    pending.add(promise);
    return promise;
  });
  Object.assign(h.view, { git: {}, watching: new Map(), checked: {}, unsure: new Set(), at: {}, busy: {}, ready: {} });
  let refreshes = 0;
  h.view.refreshGit = () => refreshes++;
  const key = (folder: string) => JSON.stringify([null, folder]);
  for (let i = 0; i < 75; i++) {
    const repo = "/repo-" + i + "/.git", folder = "/repo-" + i;
    h.view.git[key(folder)] = { repo: key(repo) };
    h.view.git[key("/worktree")] = { repo: key(repo) };
    h.view.watch(repo, h.cx);
    h.view.watch(repo, h.cx);
    expect(pending.size).toBe(1);
    h.view.due(100, [{ id: "tree", folder: "/worktree" }], []);
    expect(pending.size).toBe(1);
    h.view.due(100, [], []);
    expect(pending.size).toBe(0);
  }
  // Reopen before the old cancelled continuation runs.
  const repo = "/repo-74/.git";
  h.view.git[key("/repo-74")] = { repo: key(repo) };
  h.view.watch(repo, h.cx);
  await Promise.resolve();
  expect(h.view.watching.has(repo)).toBe(true);
  expect(pending.size).toBe(1);
  h.view.due(100, [], []);
  await Promise.all(h.tasks);
  expect(cancelled).toBe(76);
  expect(refreshes).toBe(0);
  expect(h.view.watching.size).toBe(0);
});

const machine = { name: "cloud", id: "old", target: "user@host", session: null, via: false };

test("Connect removes then pairs the same SSH machine, ignoring repeat clicks", async () => {
  const { view, calls, tasks, cx } = harness();
  view.reconnect(machine, cx);
  view.reconnect(machine, cx);
  await Promise.all(tasks);
  expect(calls).toEqual([
    ["machine", "rm", "cloud", "--json"],
    ["machine", "add", "user@host", "--name", "cloud", "--json"],
  ]);
  expect(view.reconnecting).toEqual({});
  expect(view.folded.has("cloud")).toBe(false);
});

test("Connect preserves a via command and nondefault core session", async () => {
  const { view, calls, tasks, cx } = harness();
  view.reconnect({ ...machine, via: true, target: "ssh -p 2222 host", session: "work" }, cx);
  await Promise.all(tasks);
  expect(calls[1]).toEqual([
    "machine", "add", "--via", "ssh -p 2222 host", "--name", "cloud", "--session", "work", "--json",
  ]);
});

test("a failed removal never adds, and a failed add remains retryable without another removal", async () => {
  const failure = { code: 1, stdout: "", stderr: '{"error":{"message":"no connection"}}' };
  const removed = harness([failure]);
  removed.view.reconnect(machine, removed.cx);
  await Promise.all(removed.tasks);
  expect(removed.calls).toHaveLength(1);
  expect(removed.view.reconnecting.cloud.error).toBe("no connection");
  expect(removed.view.reconnecting.cloud.removed).toBe(false);

  const added = harness([{ code: 0 }, failure]);
  added.view.reconnect(machine, added.cx);
  await Promise.all(added.tasks);
  expect(added.view.reconnecting.cloud.machine).toEqual(machine);
  expect(added.view.reconnecting.cloud.busy).toBe(false);
  added.view.reconnect(machine, added.cx);
  await Promise.all(added.tasks);
  expect(added.calls.map(c => c[1])).toEqual(["rm", "add", "add"]);
  expect(added.view.reconnecting).toEqual({});
});

test("temporary reconnects remain temporary", async () => {
  const { view, calls, tasks, cx } = harness();
  view.reconnect({ ...machine, temporary: true }, cx);
  await Promise.all(tasks);
  expect(calls[1]).toContain("--temp");
});

test("failed pairing survives a sidebar restart and retries without removal", async () => {
  const failed = harness([{ code: 0 }, { code: 1, stderr: "core too old" }]);
  failed.view.reconnect(machine, failed.cx);
  await Promise.all(failed.tasks);
  const restarted = harness([], failed.storage);
  restarted.view.init({}, restarted.cx);
  expect(restarted.view.reconnecting.cloud.machine).toEqual(machine);
  expect(restarted.view.reconnecting.cloud.error).toBe("core too old");
  expect(restarted.view.reconnecting.cloud.busy).toBe(false);
  restarted.view.reconnect(machine, restarted.cx);
  await Promise.all(restarted.tasks);
  expect(restarted.calls.map(c => c[1])).toEqual(["add"]);
  const completed = harness([], failed.storage);
  completed.view.init({}, completed.cx);
  expect(completed.view.reconnecting).toEqual({});
});

test("unexpected transport failures clear the busy state", async () => {
  const { view, tasks, cx } = harness([new Error("offline")]);
  view.reconnect(machine, cx);
  await Promise.all(tasks);
  expect(view.reconnecting.cloud.busy).toBe(false);
  expect(view.reconnecting.cloud.error).toBe("offline");
});

function orderedHarness(ids: string[]) {
  const h = harness([], new Map(), ids.map(id => ({ id, name: id, folder: "/" + id })));
  h.view.git = {};
  h.view.shown = new Set(ids);
  h.view.born = {};
  h.view.pressed = null;
  h.view.over = null;
  const git = (id: string, repo: string, linked: boolean) => {
    const s = h.snapshot.find(s => s.id === id)!;
    h.view.git[JSON.stringify([s.machine ?? null, s.folder])] = { repo, linked };
  };
  const flush = () => {
    for (const { id, index } of h.moves.splice(0)) {
      const from = h.snapshot.findIndex(s => s.id === id);
      h.snapshot.splice(index - 1, 0, h.snapshot.splice(from, 1)[0]);
    }
  };
  const rows = () => h.view.ordered();
  const order = () => h.snapshot.map(s => s.id);
  return { ...h, git, flush, rows, order };
}

test("the sidebar reconciles a full batch once, then the core echo is a no-op", () => {
  const h = orderedHarness(["other", "a", "main", "tail", "b"]);
  h.git("main", "repo", false);
  h.git("a", "repo", true);
  h.git("b", "repo", true);
  expect(h.rows().map((r: any) => r.w.id)).toEqual(["other", "main", "a", "b", "tail"]);
  expect(h.moves).toEqual([{ id: "main", index: 2 }, { id: "b", index: 4 }]);
  h.rows();
  expect(h.moves).toHaveLength(2);
  h.flush();
  h.rows();
  expect(h.moves).toEqual([]);
  expect(h.order()).toEqual(["other", "main", "a", "b", "tail"]);
});

test("unshown spaces are preserved and orphan worktrees stay in model order", () => {
  const h = orderedHarness(["new", "orphan", "a", "main"]);
  h.view.shown.delete("new");
  h.view.born.new = Date.now();
  h.git("orphan", "elsewhere", true);
  h.git("main", "repo", false);
  h.git("a", "repo", true);
  expect(h.rows().map((r: any) => r.w.id)).toEqual(["orphan", "main", "a"]);
  h.flush();
  expect(h.order()).toEqual(["new", "orphan", "main", "a"]);
});

test("machines and duplicate main-checkout spaces keep their own order", () => {
  const h = orderedHarness(["a", "main", "main2", "remote-a", "remote-main"]);
  for (const s of h.snapshot) if (s.id.startsWith("remote-")) s.machine = "cloud";
  h.git("main", "local-repo", false);
  h.git("main2", "local-repo", false);
  h.git("a", "local-repo", true);
  h.git("remote-main", "remote-repo", false);
  h.git("remote-a", "remote-repo", true);
  h.rows();
  h.flush();
  expect(h.order()).toEqual(["main", "a", "main2", "remote-main", "remote-a"]);
  expect(h.rows().filter((r: any) => r.tree).map((r: any) => r.w.id)).toEqual(["a", "remote-a"]);
  expect(h.moves).toEqual([]);
});

test("dragging a main checkout moves the right id and its children follow", () => {
  const h = orderedHarness(["other", "topic", "main", "last"]);
  h.git("main", "repo", false);
  h.git("topic", "repo", true);
  const first = h.rows();
  h.flush();
  // The row was built before reconciliation: neither its old index nor the
  // dragged row's old index may be used to resolve the drop.
  h.view.pressed = "main";
  h.view.over = "last";
  h.view.row(first.find((r: any) => r.w.id === "last"), {});
  h.handlers.on_mouse_up({}, h.cx);
  expect(h.moves).toEqual([{ id: "main", index: 4 }]);
  h.flush();
  h.rows();
  h.flush();
  expect(h.order()).toEqual(["other", "last", "main", "topic"]);
  h.rows();
  expect(h.moves).toEqual([]);
});

test("a machine becoming ready retries a previously rejected batch", () => {
  const h = orderedHarness(["topic", "main"]);
  h.git("main", "repo", false);
  h.git("topic", "repo", true);
  h.availability[0].layout = "unavailable";
  h.rows();
  h.moves.splice(0); // The unavailable machine rejected the moves.
  h.rows();
  expect(h.moves).toEqual([]);
  h.availability[0].layout = "ready";
  h.rows();
  expect(h.moves).toEqual([{ id: "main", index: 1 }]);
  h.flush();
  h.rows();
  expect(h.moves).toEqual([]);
});

test("a lost write retries after settling even without an intermediate ordered render", () => {
  const now = spyOn(Date, "now").mockReturnValue(10000);
  try {
    const h = orderedHarness(["topic", "main"]);
    h.git("main", "repo", false);
    h.git("topic", "repo", true);
    h.rows();
    h.flush();
    // A mirror conflict restores the original same-ID order before rendering.
    h.snapshot.reverse();
    now.mockReturnValue(10999);
    h.rows();
    expect(h.moves).toEqual([]);
    now.mockReturnValue(11000);
    let notified = false;
    h.view.due = () => new Set();
    h.view.checkNew({ notify() { notified = true; } });
    expect(notified).toBe(true);
    h.rows();
    expect(h.moves).toEqual([{ id: "main", index: 1 }]);
    h.rows();
    expect(h.moves).toHaveLength(1);
    h.flush();
    h.rows();
    now.mockReturnValue(12000);
    h.rows();
    expect(h.moves).toEqual([]);
    expect(h.view.ordering).toBeNull();
  } finally {
    now.mockRestore();
  }
});

test("settled retries wait for the affected machine to be ready", () => {
  const now = spyOn(Date, "now").mockReturnValue(10000);
  try {
    const h = orderedHarness(["topic", "main"]);
    h.git("main", "repo", false);
    h.git("topic", "repo", true);
    h.availability[0].layout = "unavailable";
    h.rows();
    h.moves.splice(0);
    now.mockReturnValue(12000);
    expect(h.view.orderingDue(Date.now())).toBe(false);
    h.rows();
    expect(h.moves).toEqual([]);
    h.availability[0].layout = "ready";
    h.rows();
    expect(h.moves).toEqual([{ id: "main", index: 1 }]);
  } finally {
    now.mockRestore();
  }
});

test("no reconciliation without a rendered sidebar", () => {
  const h = orderedHarness(["topic", "main"]);
  h.git("main", "repo", false);
  h.git("topic", "repo", true);
  expect(h.moves).toEqual([]);
  h.rows();
  h.flush();
  expect(h.order()).toEqual(["main", "topic"]);
});

test("git checks run a few spaces at a time, not every space at once", async () => {
  let running = 0, most = 0;
  const execGit = async () => {
    running++;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    running--;
    return { code: 0, stdout: "/repo\n", stderr: "" };
  };
  const h = harness([], new Map(), [], execGit);
  Object.assign(h.view, { git: {}, checked: {}, unsure: new Set(), pending: new Set(), watching: new Map() });
  h.view.watch = () => {};
  const keys = Array.from({ length: 40 }, (_, i) => JSON.stringify([null, `/repo/${i}`]));
  h.view.refreshGit(keys, h.cx);
  await Promise.all(h.tasks);
  expect(Object.values(h.view.git).filter(Boolean)).toHaveLength(40);
  expect(most).toBeLessThanOrEqual(12);
});

// The list scrolls by its direct children, so the active space's place counts machine headers too.
function scrollHarness(spaces: Space[]) {
  const h = harness([], new Map(), spaces);
  Object.assign(h.view, { git: {}, checked: {}, unsure: new Set(), pending: new Set(), watching: new Map(), folded: new Set(), machines: [] });
  h.view.shown = new Set(spaces.map(s => s.id));
  h.view.born = {};
  return h;
}
const withHandle = (h: ReturnType<typeof harness>) => { h.view.scroll = { calls: [] as number[], scroll_to_item(i: number) { this.calls.push(i); } }; return h; };
const spaceList = (ids: string[], active: string, remote: string[] = []): Space[] =>
  ids.map(id => ({ id, name: id, folder: "/" + id, active: id === active, ...(remote.includes(id) ? { machine: "cloud" } : {}) }));

test("the active space is brought into view once, and left alone while it stays put", () => {
  const h = withHandle(scrollHarness(spaceList(["a", "b", "c", "d"], "c")));
  h.view.render();
  expect(h.view.scroll.calls).toEqual([2]);
  expect(h.tracked).toEqual([h.view.scroll]); // the list is the area that handle scrolls
  h.view.render();
  h.view.render();
  expect(h.view.scroll.calls).toEqual([2]);
  h.snapshot.forEach(s => { s.active = s.id === "a"; });
  h.view.render();
  expect(h.view.scroll.calls).toEqual([2, 0]);
});

test("the active space's place counts a remote machine's header and rows", () => {
  const ids = ["a", "b", "r1", "r2"];
  const h = withHandle(scrollHarness(spaceList(ids, "r2", ["r1", "r2"])));
  h.view.render();
  // children: this computer's header, a, b, cloud's header, r1, r2
  expect(h.view.scroll.calls).toEqual([5]);
});

test("a folded machine's active space has no row to reveal", () => {
  const h = withHandle(scrollHarness(spaceList(["a", "r1"], "r1", ["r1"])));
  h.view.folded = new Set(["cloud"]);
  h.view.render();
  expect(h.view.scroll.calls).toEqual([]);
});

test("the narrow rail reveals the same child", () => {
  const h = withHandle(scrollHarness(spaceList(["a", "b", "c"], "c")));
  h.env.layout = { id: "sidebar", size: { px: 100 } };
  h.view.render();
  expect(h.view.scroll.calls).toEqual([2]);
});

test("the list reveals the active space again when its own size changes, and only then", () => {
  const h = withHandle(scrollHarness(spaceList(["a", "b", "c", "d"], "d")));
  let notified = 0;
  h.cx.notify = () => { notified++; };
  h.view.render();
  expect(h.view.scroll.calls).toEqual([3]);
  h.handlers.on_size_change({ width: 200, height: 60 }, h.cx);
  expect(h.view.scroll.calls).toEqual([3, 3]);
  expect(notified).toBe(1);
  h.view.render();
  expect(h.view.scroll.calls).toEqual([3, 3]);
});

test("a size change with no active row drawn asks for nothing", () => {
  const h = withHandle(scrollHarness(spaceList(["a", "r1"], "r1", ["r1"])));
  h.view.folded = new Set(["cloud"]);
  h.view.render();
  h.handlers.on_size_change({ width: 200, height: 60 }, h.cx);
  expect(h.view.scroll.calls).toEqual([]);
});

test("the list reveals the active space again when a machine header shifts its place", () => {
  const h = withHandle(scrollHarness(spaceList(["a", "b", "c", "d"], "b")));
  h.view.render();
  expect(h.view.scroll.calls).toEqual([1]);
  // A machine joins: its header and rows come after this computer's, and now this computer gets a header too,
  // so the same active space sits one child further down.
  h.snapshot.push({ id: "r1", name: "r1", folder: "/r1", machine: "cloud", active: false });
  h.view.shown.add("r1");
  h.view.render();
  expect(h.view.scroll.calls).toEqual([1, 2]);
  h.view.render();
  expect(h.view.scroll.calls).toEqual([1, 2]);
});

test("Clankie worktree auto-names display their project slug unless manually renamed", () => {
  const spaceLabel = new Function("View", `${source}; return spaceLabel;`)(class {});
  expect(spaceLabel({ id: "clankie-core", name: "wt-kira-1bb4b2", named: false })).toBe("core");
  expect(spaceLabel({ id: "clankie-mmo-flow", name: "mmo-flow", named: false })).toBe("mmo-flow");
  expect(spaceLabel({ id: "clankie-app", name: "clankie-app", named: false })).toBe("app");
  expect(spaceLabel({ id: "clankie-app", name: "iOS Beta", named: true })).toBe("iOS Beta");
  expect(spaceLabel({ id: "sp123", name: "wt-manual", named: false })).toBe("wt-manual");
});

test("space tooltips summarize Clankie spaces, git context, tab status, and shortcuts", () => {
  const spaceTooltip = new Function("View", `${source}; return spaceTooltip;`)(class {});
  const tip = spaceTooltip(
    {
      id: "clankie-core",
      name: "wt-kira-1bb4b2",
      named: false,
      folder: "/Users/james/clankie-v2/core/.local/wt-kira-1bb4b2",
      tabs: [
        { id: "t1", status: "working", settled: false },
        { id: "t2", status: "blocked", settled: false },
        { id: "t3", status: "idle", settled: false },
        { id: "t4", status: "done", settled: true },
      ],
    },
    2,
    { name: "core", branch: "feat/fleet" },
    "macos",
  );
  expect(tip).toBe("core (Clankie) · feat/fleet · 3 tabs · 1 needs you, 1 working · ⌃3");

  const linuxTip = spaceTooltip({ id: "sp1", name: "~", folder: "/home/u", tabs: [] }, 0, null, "linux");
  expect(linuxTip).toBe("~ · Ctrl+1");

  const tenth = spaceTooltip({ id: "sp10", name: "notes", folder: "/home/u/notes", tabs: [] }, 9, null, "macos");
  expect(tenth).toBe("notes · u/notes");
});

test("unnamed browser tabs in spaces show their page title or url host", () => {
  const tabName = new Function("View", `${source}; return tabName;`)(class {});
  expect(tabName({ name: "1", named: false }, { mod: "native-browser", title: "Datadog Monitor", url: "https://app.datadoghq.com/monitors/1" })).toBe("Datadog Monitor");
  expect(tabName({ name: "1", named: false }, { mod: "native-browser", title: "native-browser", url: "https://www.linear.app/vibes" })).toBe("linear.app");
  expect(tabName({ name: "1", named: false }, { mod: "native-browser", title: "", url: "http://localhost:3000" })).toBe("localhost:3000");
  expect(tabName({ name: "Custom", named: true }, { mod: "native-browser", title: "Datadog Monitor", url: "https://app.datadoghq.com" })).toBe("Custom");
});

test("tab names in spaces match the top tab bar for agents, shells, and manual names", () => {
  const tabName = new Function("View", `${source}; return tabName;`)(class {});
  const claude = { program: { name: "Claude Code", key: "claude", agent: true }, terminal: "t2", title: "ORC-979 Mitto agent update" };
  expect(tabName({ name: "1", named: false }, claude)).toBe("ORC-979 Mitto agent update");
  expect(tabName({ name: "Claude Code", named: true }, claude)).toBe("ORC-979 Mitto agent update");
  expect(tabName({ name: "1", named: false }, { ...claude, title: "✦ [web] login" })).toBe("[web] login");
  expect(tabName({ name: "1", named: false }, { ...claude, title: "[ ! ] review PR" })).toBe("review PR");
  expect(tabName({ name: "fix login", named: true }, claude)).toBe("fix login");
  expect(tabName({ name: "1", named: false }, { ...claude, title: "~/src/api" })).toBe("Claude Code");
  expect(tabName({ name: "1", named: false }, { ...claude, title: "✦ /tmp" })).toBe("Claude Code");
  expect(tabName({ name: "1", named: false }, { ...claude, title: "t2" })).toBe("Claude Code");
  expect(tabName({ name: "1", named: false }, { program: { name: "zsh", key: "zsh" }, title: "vim notes.md" })).toBe("zsh");
  expect(tabName({ name: "1", named: false }, undefined)).toBe("Terminal");
});

test("browser tabs in spaces render multicolor images, brand-tinted svgs, and globe fallbacks", () => {
  const svgs: { path: string; color?: string }[] = [];
  const imgs: string[] = [];
  const makeEl = (entry?: { color?: string }): any => {
    const proxy: any = new Proxy({}, {
      get: (_, method) => (...args: any[]) => {
        if (method === "text_color" && entry) entry.color = args[0];
        return proxy;
      },
    });
    return proxy;
  };
  const tabIcon = new Function("View", "svg", "image", `${source}; return tabIcon;`)(
    class {},
    (path: string) => { const entry: { path: string; color?: string } = { path }; svgs.push(entry); return makeEl(entry); },
    (path: string) => { imgs.push(path); return makeEl(); },
  );
  const t = new Proxy({}, { get: () => "#999999" });
  tabIcon({ mod: "native-browser", icon: "mods/native-browser/sites/gitlab.svg", icon_tint: false }, t);
  tabIcon({ mod: "native-browser", icon: "mods/native-browser/sites/linear.svg", icon_tint: true, icon_color: "#5E6AD2" }, t);
  tabIcon({ mod: "native-browser" }, t);
  expect(imgs).toEqual(["mods/native-browser/sites/gitlab.svg"]);
  expect(svgs).toEqual([
    { path: "mods/native-browser/sites/linear.svg", color: "#5E6AD2" },
    { path: "mods/native-browser/browser.svg", color: "#999999" },
  ]);
});

test("dragging tabs in spaces reorders within a space and moves across spaces on the same machine", () => {
  const ran: [string, unknown][] = [];
  const snapshot: any[] = [
    { id: "s1", name: "general", folder: "/a", active: true, tabs: [{ id: "t1", name: "one" }, { id: "t2", name: "two" }, { id: "t3", name: "three" }] },
    { id: "s2", name: "watchdog", folder: "/b", active: false, tabs: [{ id: "t4", name: "four" }] },
    { id: "s3", name: "remote", folder: "/r", machine: "cloud", active: false, tabs: [{ id: "t5", name: "five" }] },
  ];
  const byId = new Map<string, Record<string, (...args: any[]) => void>>();
  const makeEl = (): any => {
    let id = "";
    const handlers: Record<string, (...args: any[]) => void> = {};
    const proxy: any = new Proxy({}, {
      get: (_, method) => (...args: any[]) => {
        if (method === "id") {
          id = String(args[0]);
          byId.set(id, handlers);
        } else if (method === "when") {
          if (args[0]) args[1](proxy);
        } else if (String(method).startsWith("on_")) {
          const key = method === "on_mouse_down" || method === "on_mouse_up" ? `${String(method)}:${args[0]}` : String(method);
          handlers[key] = args.at(-1);
        }
        return proxy;
      },
    });
    return proxy;
  };
  const Spaces = new Function("View", "hc", "localStorage", "spaces", "panes", "run", "openOverlay", "v_flex", "h_flex", "div", "svg", "image", "shared", "machines", "exec", "window", "watchFolder", "ScrollHandle", "theme", "layout", "setShared", `${source}; return Spaces;`)(
    class {}, async () => ({ code: 0, stdout: "{}", stderr: "" }),
    { setItem() {}, getItem: () => null },
    () => snapshot, () => [],
    (name: string, args: unknown) => ran.push([name, args]),
    () => {},
    makeEl, makeEl, makeEl, makeEl, makeEl,
    () => null, () => [{ name: null, layout: "ready" }], undefined, () => ({ active: true }), undefined,
    { new: () => ({ scroll_to_item() {} }) },
    () => new Proxy({}, { get: () => "#000000" }), () => null, () => {},
  );
  const view = new Spaces();
  view.reconnecting = {};
  view.folded = new Set();
  view.open = new Set(["s1", "s2", "s3"]);
  view.pressed = null;
  view.over = null;
  view.tabPressed = null;
  view.tabOver = null;
  const cx = { stop_propagation() {}, notify() {} };
  const t = new Proxy({}, { get: () => "#000000" });

  // Reorder t1 onto t3 within s1
  view.tabRows(snapshot[0], t, []);
  byId.get("space-tab-t1")!["on_mouse_down:left"]({}, cx);
  byId.get("space-tab-t3")!["on_mouse_move"]({}, cx);
  byId.get("space-tab-t3")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["tab.move", { id: "t1", index: 3 }]]);

  // Click t2 without dragging selects it
  ran.length = 0;
  view.tabRows(snapshot[0], t, []);
  byId.get("space-tab-t2")!["on_mouse_down:left"]({}, cx);
  byId.get("space-tab-t2")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["tab.select", { id: "t2" }]]);

  // Drag t2 from s1 onto t4 in s2 (same machine)
  ran.length = 0;
  view.tabRows(snapshot[0], t, []);
  view.tabRows(snapshot[1], t, []);
  byId.get("space-tab-t2")!["on_mouse_down:left"]({}, cx);
  byId.get("space-tab-t4")!["on_mouse_move"]({}, cx);
  byId.get("space-tab-t4")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["tab.move", { id: "t2", space: "s2", index: 1 }]]);

  // Drag t2 from s1 onto s2 space header row
  ran.length = 0;
  view.tabRows(snapshot[0], t, []);
  view.row({ w: snapshot[1], i: 1, g: null, tree: null }, t);
  byId.get("space-tab-t2")!["on_mouse_down:left"]({}, cx);
  byId.get("space-s2")!["on_mouse_move"]({}, cx);
  byId.get("space-s2")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["tab.move", { id: "t2", space: "s2" }]]);

  // Cross-machine drag from s1 onto s3 is refused
  ran.length = 0;
  view.tabRows(snapshot[0], t, []);
  view.tabRows(snapshot[2], t, []);
  byId.get("space-tab-t2")!["on_mouse_down:left"]({}, cx);
  byId.get("space-tab-t5")!["on_mouse_move"]({}, cx);
  byId.get("space-tab-t5")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([]);
});

test("spaces keyboard navigation supports j/k/h/l, enter, esc, and lets ctrl-` bubble", () => {
  const ran: [string, unknown][] = [];
  const snapshot: any[] = [
    { id: "s1", name: "general", folder: "/a", active: true, tabs: [{ id: "t1", name: "one", active: true }, { id: "t2", name: "two" }] },
    { id: "s2", name: "api", folder: "/b", active: false, tabs: [{ id: "t3", name: "three" }] },
  ];
  const makeEl = (): any => new Proxy({}, { get: () => () => makeEl() });
  const Spaces = new Function("View", "hc", "localStorage", "spaces", "panes", "focused", "run", "openOverlay", "v_flex", "h_flex", "div", "svg", "image", "shared", "machines", "exec", "window", "watchFolder", "ScrollHandle", "theme", "layout", "setShared", `${source}; return Spaces;`)(
    class {}, async () => ({ code: 0, stdout: "{}", stderr: "" }),
    { setItem() {}, getItem: () => null },
    () => snapshot, () => [], () => ({ block: "spaces" }),
    (name: string, args: unknown) => ran.push([name, args]),
    () => {}, makeEl, makeEl, makeEl, makeEl, makeEl,
    () => null, () => [{ name: null, layout: "ready" }], undefined, () => ({ active: true }), undefined,
    { new: () => ({ scroll_to_item() {} }) },
    () => new Proxy({}, { get: () => "#000000" }), () => null, () => {},
  );
  const view = new Spaces();
  Object.assign(view, { git: {}, checked: {}, unsure: new Set(), watching: new Map(), folded: new Set(), open: new Set(), shown: new Set(["s1", "s2"]), born: {}, machines: [], reconnecting: {}, scroll: { scroll_to_item() {} } });
  let stopped = 0;
  const cx = { stop_propagation() { stopped++; }, notify() {} };
  const t = new Proxy({}, { get: () => "#000000" });

  // Ctrl+` must not be stopped so global focus.cycle handles it
  view.grouped(t, false);
  view.cursor = view.initialCursor();
  expect(view.cursor).toBe("space:s1");
  view.handleKey({ key: "`", modifiers: { control: true } }, cx);
  expect(stopped).toBe(0);

  // l expands s1, second l steps into t1, j moves to t2, enter selects t2 + returns to pane
  view.handleKey({ key: "l" }, cx);
  expect(view.open.has("s1")).toBe(true);
  view.grouped(t, false);
  view.handleKey({ key: "l" }, cx);
  expect(view.cursor).toBe("tab:t1");
  view.handleKey({ key: "j" }, cx);
  expect(view.cursor).toBe("tab:t2");
  view.handleKey({ key: "enter" }, cx);
  expect(ran).toEqual([["tab.select", { id: "t2" }], ["focus.cycle", { direction: "pane" }]]);

  // h from tab jumps to parent space, second h collapses it, j moves to s2, esc returns to pane
  ran.length = 0;
  view.handleKey({ key: "h" }, cx);
  expect(view.cursor).toBe("space:s1");
  view.handleKey({ key: "h" }, cx);
  expect(view.open.has("s1")).toBe(false);
  view.grouped(t, false);
  view.handleKey({ key: "j" }, cx);
  expect(view.cursor).toBe("space:s2");
  view.handleKey({ key: "escape" }, cx);
  expect(ran).toEqual([["focus.cycle", { direction: "pane" }]]);
});

test("dropping a dragged pane onto a tab or space row in spaces runs pane.move", () => {
  const ran: [string, unknown][] = [];
  let drag: unknown = { pane: "p1", tab: "t1", space: "s1", machine: null };
  const snapshot: any[] = [
    { id: "s1", name: "general", folder: "/a", active: true, tabs: [{ id: "t1", name: "one" }, { id: "t2", name: "two" }] },
    { id: "s2", name: "api", folder: "/b", active: false, tabs: [{ id: "t3", name: "three" }] },
  ];
  const byId = new Map<string, Record<string, (...args: any[]) => void>>();
  const makeEl = (): any => {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const proxy: any = new Proxy({}, {
      get: (_, method) => (...args: any[]) => {
        if (method === "id") byId.set(String(args[0]), handlers);
        else if (method === "when") { if (args[0]) args[1](proxy); }
        else if (String(method).startsWith("on_")) {
          const key = method === "on_mouse_down" || method === "on_mouse_up" ? `${String(method)}:${args[0]}` : String(method);
          handlers[key] = args.at(-1);
        }
        return proxy;
      },
    });
    return proxy;
  };
  const Spaces = new Function("View", "hc", "localStorage", "spaces", "panes", "focused", "run", "openOverlay", "v_flex", "h_flex", "div", "svg", "image", "shared", "machines", "exec", "window", "watchFolder", "ScrollHandle", "theme", "layout", "setShared", `${source}; return Spaces;`)(
    class {}, async () => ({ code: 0, stdout: "{}", stderr: "" }),
    { setItem() {}, getItem: () => null },
    () => snapshot, () => [], () => null,
    (name: string, args: unknown) => ran.push([name, args]),
    () => {}, makeEl, makeEl, makeEl, makeEl, makeEl,
    (key: string) => (key === "pane.drag" ? drag : null),
    () => [{ name: null, layout: "ready" }], undefined, () => ({ active: true }), undefined,
    { new: () => ({ scroll_to_item() {} }) },
    () => new Proxy({}, { get: () => "#000000" }), () => null,
    (key: string, val: unknown) => { if (key === "pane.drag") drag = val; },
  );
  const view = new Spaces();
  Object.assign(view, { git: {}, checked: {}, unsure: new Set(), watching: new Map(), folded: new Set(), open: new Set(["s1", "s2"]), shown: new Set(["s1", "s2"]), born: {}, machines: [], reconnecting: {} });
  const cx = { stop_propagation() {}, notify() {} };
  const t = new Proxy({}, { get: () => "#000000" });

  view.tabRows(snapshot[0], t, []);
  byId.get("space-tab-t2")!["on_mouse_up:left"]({}, cx);
  expect(drag).toBeNull();
  expect(ran).toEqual([["pane.move", { pane: "p1", tab: "t2" }]]);

  ran.length = 0;
  drag = { pane: "p1", tab: "t1", space: "s1", machine: null };
  view.row({ w: snapshot[1], i: 1, g: null, tree: null }, t);
  byId.get("space-s2")!["on_mouse_up:left"]({}, cx);
  expect(drag).toBeNull();
  expect(ran).toEqual([["pane.move", { pane: "p1", tab: "new", space: "s2" }]]);
});

test("spaces list keeps a stable id, does not snap to active while dragging, and edge auto-scrolls", () => {
  const snapshot: any[] = [
    { id: "s1", name: "top", folder: "/a", active: true, tabs: [{ id: "t1", name: "one" }, { id: "t2", name: "two" }, { id: "t3", name: "three" }] },
    { id: "s2", name: "mid", folder: "/b", active: false, tabs: [{ id: "t4", name: "four" }, { id: "t5", name: "five" }] },
    { id: "s3", name: "bot", folder: "/c", active: false, tabs: [{ id: "t6", name: "six" }] },
  ];
  const byId = new Map<string, Record<string, (...args: any[]) => void>>();
  const makeEl = (): any => {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const proxy: any = new Proxy({}, {
      get: (_, method) => (...args: any[]) => {
        if (method === "id") byId.set(String(args[0]), handlers);
        else if (method === "when") { if (args[0]) args[1](proxy); }
        else if (String(method).startsWith("on_")) {
          const key = method === "on_mouse_down" || method === "on_mouse_up" ? `${String(method)}:${args[0]}` : String(method);
          handlers[key] = args.at(-1);
        }
        return proxy;
      },
    });
    return proxy;
  };
  const scrollCalls: number[] = [];
  const Spaces = new Function("View", "hc", "localStorage", "spaces", "panes", "focused", "run", "openOverlay", "v_flex", "h_flex", "div", "svg", "image", "shared", "machines", "exec", "window", "watchFolder", "ScrollHandle", "theme", "layout", "setShared", `${source}; return Spaces;`)(
    class {}, async () => ({ code: 0, stdout: "{}", stderr: "" }),
    { setItem() {}, getItem: () => null },
    () => snapshot, () => [], () => null,
    () => {}, () => {}, makeEl, makeEl, makeEl, makeEl, makeEl,
    () => null, () => [{ name: null, layout: "ready" }], undefined, () => ({ active: true }), undefined,
    { new: () => ({ scroll_to_item(i: number) { scrollCalls.push(i); } }) },
    () => new Proxy({}, { get: () => "#000000" }), () => null, () => {},
  );
  const view = new Spaces();
  const timers: ((cx: any) => void)[] = [];
  const cx = { stop_propagation() {}, notify() {}, timer: { every(_ms: number, fn: (cx: any) => void) { timers.push(fn); } }, spawn() {} };
  view.refreshMachines = () => {};
  view.init({}, cx);
  view.open = new Set(["s1", "s2", "s3"]);
  view.render();

  expect(byId.has("spaces-list")).toBe(true);
  expect(byId.has("spaces-root")).toBe(true);
  expect(scrollCalls).toEqual([0]);

  scrollCalls.length = 0;
  view.tabPressed = { id: "t1", space: "s1" };
  view.tabOver = { kind: "tab", id: "t4", space: "s2" };
  byId.get("spaces-list")!["on_size_change"]({ width: 200, height: 300 }, cx);
  expect(scrollCalls).toEqual([]);

  byId.get("spaces-root")!["on_mouse_move"]({ local_position: { x: 40, y: 280 }, bounds: { x: 0, y: 0, width: 200, height: 300 } }, cx);
  expect(scrollCalls).toEqual([6]);
  timers.at(-1)!(cx);
  expect(scrollCalls).toEqual([6, 7]);
  timers.at(-1)!(cx);
  expect(scrollCalls).toEqual([6, 7, 8]);
  timers.at(-1)!(cx);
  expect(scrollCalls).toEqual([6, 7, 8]);

  byId.get("spaces-root")!["on_mouse_move"]({ local_position: { x: 40, y: 150 }, bounds: { x: 0, y: 0, width: 200, height: 300 } }, cx);
  timers.at(-1)!(cx);
  expect(scrollCalls).toEqual([6, 7, 8]);

  byId.get("spaces-root")!["on_mouse_move"]({ local_position: { x: 40, y: 40 }, bounds: { x: 0, y: 0, width: 200, height: 300 } }, cx);
  expect(scrollCalls).toEqual([6, 7, 8, 4]);

  byId.get("spaces-root")!["on_hover"](false, cx);
  timers.at(-1)!(cx);
  expect(scrollCalls).toEqual([6, 7, 8, 4]);

  view.clearDrag();
  scrollCalls.length = 0;
  byId.get("spaces-list")!["on_size_change"]({ width: 200, height: 280 }, cx);
  expect(scrollCalls).toEqual([0]);
});

test("dragging a space reorders across expanded tab rows, fast drops, list padding, and compact rail", () => {
  const snapshot: any[] = [
    { id: "s1", name: "reviews", folder: "/a", active: true, tabs: [{ id: "t1", name: "one" }, { id: "t2", name: "two" }] },
    { id: "s2", name: "general", folder: "/b", active: false, tabs: [{ id: "t3", name: "three" }] },
    { id: "s3", name: "watchdog", folder: "/c", active: false, tabs: [] },
  ];
  const ran: any[] = [];
  const byId = new Map<string, Record<string, (...args: any[]) => void>>();
  const makeEl = (): any => {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const proxy: any = new Proxy({}, {
      get: (_, method) => (...args: any[]) => {
        if (method === "id") byId.set(String(args[0]), handlers);
        else if (method === "when") { if (args[0]) args[1](proxy); }
        else if (String(method).startsWith("on_")) {
          const key = method === "on_mouse_down" || method === "on_mouse_up" ? `${String(method)}:${args[0]}` : String(method);
          handlers[key] = args.at(-1);
        }
        return proxy;
      },
    });
    return proxy;
  };
  let sidebarWidth = 260;
  const Spaces = new Function("View", "hc", "localStorage", "spaces", "panes", "focused", "run", "openOverlay", "v_flex", "h_flex", "div", "svg", "image", "shared", "machines", "exec", "window", "watchFolder", "ScrollHandle", "theme", "layout", "setShared", `${source}; return Spaces;`)(
    class {}, async () => ({ code: 0, stdout: "{}", stderr: "" }),
    { setItem() {}, getItem: () => null },
    () => snapshot, () => [], () => null,
    (name: string, args: any) => ran.push([name, args]), () => {},
    makeEl, makeEl, makeEl, makeEl, makeEl,
    () => null, () => [{ name: null, layout: "ready" }], undefined, () => ({ active: true }), undefined,
    { new: () => ({ scroll_to_item() {} }) },
    () => new Proxy({}, { get: () => "#000000" }), () => ({ children: [{ id: "sidebar", size: { px: sidebarWidth } }] }), () => {},
  );
  const view = new Spaces();
  const cx = { stop_propagation() {}, notify() {}, timer: { every() {} }, spawn() {} };
  view.refreshMachines = () => {};
  view.init({}, cx);
  view.open = new Set(["s1", "s2"]);
  view.render();

  byId.get("space-s3")!["on_mouse_down:left"]({}, cx);
  byId.get("space-tab-t1")!["on_mouse_move"]({}, cx);
  expect(view.over).toBe("s1");
  byId.get("space-tab-t1")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["space.move", { id: "s3", index: 1 }]]);

  ran.length = 0;
  byId.get("space-s3")!["on_mouse_down:left"]({}, cx);
  byId.get("space-s2")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["space.move", { id: "s3", index: 2 }]]);

  ran.length = 0;
  byId.get("space-s3")!["on_mouse_down:left"]({}, cx);
  byId.get("space-s1")!["on_mouse_move"]({}, cx);
  byId.get("spaces-list")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["space.move", { id: "s3", index: 1 }]]);

  ran.length = 0;
  sidebarWidth = 60;
  byId.clear();
  view.render();
  byId.get("space-s3")!["on_mouse_down:left"]({}, cx);
  byId.get("space-s1")!["on_mouse_move"]({}, cx);
  byId.get("space-s1")!["on_mouse_up:left"]({}, cx);
  expect(ran).toEqual([["space.move", { id: "s3", index: 1 }]]);
});

test("space avatars keep complete emoji sequences", () => {
  const spaceAvatar = new Function("View", `${source}; return spaceAvatar;`)(class {});
  const england = "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
  const cases = [
    ["🐼 notes", "🐼"],
    ["⚙️ops", "⚙️"],
    ["🧑🏻‍🦳Old", "🧑🏻‍🦳"],
    ["🧑🏻‍🦳", "🧑🏻‍🦳"],
    ["✌🏻 peace", "✌🏻"],
    ["☝🏻 up", "☝🏻"],
    ["⛹🏻‍♀️ play", "⛹🏻‍♀️"],
    ["🖥️ server", "🖥️"],
    ["🖥 desk", "🖥"],
    ["🇦🇹 trip", "🇦🇹"],
    [`${england} trip`, england],
    ["🏳️‍🌈 Pride", "🏳️‍🌈"],
    ["1️⃣ eins", "1️⃣"],
    ["© Corp", "©"],
    ["⚙ops", "⚙"],
    ["☕︎ cafe", "☕"],
    ["plain", "P"],
    ["", "?"],
  ];
  for (const [name, avatar] of cases) expect(spaceAvatar(name)).toBe(avatar);
});

test("space rows keep the full label and omit matching git details after an emoji", () => {
  const h = harness();
  const t = new Proxy({}, { get: () => "#000000" });
  const g = { name: "herdr-app", branch: "topic", ahead: 2, behind: 0 };
  const rowLabels = (name: string, tree: string | null = null) => {
    h.labels.length = 0;
    h.view.row({ w: { id: "s1", name }, i: 0, g, tree }, t);
    return h.labels;
  };
  expect(rowLabels("🐼 Herdr-App")).toEqual(["🐼 Herdr-App", "topic", "↑2"]);
  expect(rowLabels("✌🏻 topic")).toEqual(["✌🏻 topic", "herdr-app", "↑2"]);
  expect(rowLabels("🐼 topic", "└─")).toEqual(["🐼 topic", "↑2"]);
});
