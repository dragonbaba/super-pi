import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { getCapabilities, setCapabilities, RELEASE_COMPONENT_RENDER_CACHE, type TUI } from "@super-pi/tui";
import { createEventBus } from "../packages/coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime } from "../packages/coding-agent/src/core/extensions/index.ts";
import { SessionFiles } from "../packages/coding-agent/src/core/files/session-files.ts";
import { createEditToolDefinition } from "../packages/coding-agent/src/core/tools/edit.ts";
import { withFileMutationQueue } from "../packages/coding-agent/src/core/tools/file-mutation-queue.ts";
import { computeEditsDiff } from "../packages/coding-agent/src/core/tools/edit-diff.ts";
import { ToolExecutionComponent } from "../packages/coding-agent/src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { mutationFixture } from "./helpers/mutation-fixture.ts";

initTheme("dark");
const args = { path: "@fixture", edits: [{ oldText: "before", newText: "after" }] };

function row(cwd: string, definition?: ConstructorParameters<typeof ToolExecutionComponent>[4]) {
  const component = new ToolExecutionComponent("edit", "target", args, {}, definition, { requestRender() {} } as TUI, cwd);
  component.setArgsComplete();
  return component;
}

test("custom edit renders only the executing backend's result and makes no speculative request", async t => {
  const f = await mutationFixture(t);
  writeFileSync(join(f.cwd, args.path), "local\nbefore\n");
  const calls: string[] = [];
  const remote = createEditToolDefinition(f.cwd, { operations: {
    async access(path) { calls.push(path); },
    async readFile(path) { calls.push(path); return Buffer.from("remote\nbefore\n"); },
    async writeFile(path, text) { calls.push(path); assert.equal(text, "remote\nafter\n"); },
  } });
  const component = row(f.cwd, remote as ConstructorParameters<typeof ToolExecutionComponent>[4]);
  assert.equal((component as any).rendererState.previewTasksScheduled ?? 0, 0);
  assert.deepEqual(calls, []);
  const result = await remote.execute("target", args, undefined, undefined, {} as never);
  component.updateResult(result);
  assert.deepEqual(calls, Array(3).fill(join(f.cwd, args.path)));
  assert.match(component.render(100).join("\n"), /after/);
  assert.equal(readFileSync(join(f.cwd, args.path), "utf8"), "local\nbefore\n");
  component[RELEASE_COMPONENT_RENDER_CACHE]();
});

test("native, sandbox and unknown edit overrides never preview a local namesake", async t => {
  const f = await mutationFixture(t);
  writeFileSync(join(f.cwd, args.path), "before\n");
  const previous = getCapabilities();
  setCapabilities({ ...previous, hyperlinks: true });
  t.after(() => setCapabilities(previous));
  const owner = new SessionFiles(createExtensionRuntime(), createEventBus());
  t.after(() => owner.dispose());
  const base: Record<string, any> = { edit: createEditToolDefinition(f.cwd) };
  for (const mode of ["native", "sandbox", "override"]) {
    if (mode === "native") owner.install(base);
    if (mode === "sandbox") owner.installSandbox(base, () => { throw new Error("unexpected execution"); });
    const component = row(f.cwd, mode === "override" ? {} : base.edit);
    assert.equal((component as any).rendererState.previewTasksScheduled ?? 0, 0, mode);
    component.updateArgs({ ...args, path: "~/@fixture" });
    const title = component.render(100).join("\n");
    assert.match(title, /@fixture/);
    if (mode === "native") assert.ok(title.includes(pathToFileURL(join(f.cwd, "~", "@fixture")).href));
    else assert.doesNotMatch(title, /file:\/\//);
    component.updateResult({ content: [{ type: "text", text: "confirmed" }], details: { diff: "+1 confirmed" } });
    assert.match(component.render(100).join("\n"), /confirmed/, mode);
    component[RELEASE_COMPONENT_RENDER_CACHE]();
  }
});

test("settled edit result wins over pending preview, including redraw and empty results", async t => {
  const f = await mutationFixture(t);
  writeFileSync(join(f.cwd, args.path), "before\n");
  for (const result of [
    { content: [{ type: "text", text: "denied" }], isError: true },
    { content: [], details: { diff: "+1 confirmed" } },
    { content: [] },
  ]) {
    const component = row(f.cwd);
    const state = (component as any).rendererState;
    assert.equal(state.callComponent.previewPending, true);
    component.updateResult(result);
    assert.equal(state.callComponent.previewPending, false);
    for (let i = 0; i < 200 && !state.previewTasksDropped; i++) await delay(10);
    assert.equal(state.previewTasksDropped, 1);
    component.invalidate();
    assert.equal(state.previewTasksScheduled, 1);
    const text = component.render(100).join("\n");
    assert.doesNotMatch(text, /after/);
    if (result.isError) assert.match(text, /denied/);
    if (result.details) assert.match(text, /confirmed/);
    component[RELEASE_COMPONENT_RENDER_CACHE]();
  }
});

test("preview and SDK execution agree on invalid UTF-8, malformed paths and BOM/CRLF", async t => {
  const f = await mutationFixture(t);
  const file = join(f.cwd, args.path);
  const edit = createEditToolDefinition(f.cwd);
  writeFileSync(file, Buffer.from([0xff, ...Buffer.from("before")]));
  assert.match((await computeEditsDiff(args.path, args.edits, f.cwd) as any).error, /not valid UTF-8/);
  await assert.rejects(edit.execute("invalid", args, undefined, undefined, {} as never), /not valid UTF-8/);
  assert.equal(readFileSync(file)[0], 0xff);
  assert.ok("error" in await computeEditsDiff("file:///%zz", args.edits, f.cwd));
  writeFileSync(file, "\ufeffbefore\r\n");
  const preview = await computeEditsDiff(args.path, args.edits, f.cwd);
  const actual = await edit.execute("valid", args, undefined, undefined, {} as never);
  assert.ok("diff" in preview && preview.diff === actual.details?.diff);
  assert.equal(readFileSync(file, "utf8"), "\ufeffafter\r\n");
});

test("guarded edit uses the same literal tilde directory for approval, queue and commit", async t => {
  const f = await mutationFixture(t);
  const path = "~/" + basename(f.cwd) + ".txt";
  mkdirSync(join(f.cwd, "~"));
  const file = join(f.cwd, path);
  writeFileSync(file, "before\n");
  assert.equal((await f.call("read", { path: file }, "prior")).isError, false);
  const result = await f.call("edit", { ...args, path });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.equal(readFileSync(file, "utf8"), "after\n");
});

test("changing preview A to B and back discards both superseded requests", async t => {
  const f = await mutationFixture(t);
  writeFileSync(join(f.cwd, args.path), "before\n");
  const component = row(f.cwd);
  const state = (component as any).rendererState;
  component.updateArgs({ ...args, path: "other" });
  component.updateArgs(args);
  assert.equal(state.previewTasksScheduled, 3);
  for (let i = 0; i < 200 && (state.previewTasksDropped ?? 0) + (state.previewTasksAccepted ?? 0) < 3; i++) await delay(10);
  assert.equal(state.previewTasksDropped, 2);
  assert.equal(state.previewTasksAccepted, 1);
  assert.match(component.render(100).join("\n"), /after/);
  component[RELEASE_COMPONENT_RENDER_CACHE]();
});

test("cancelling an edit holds its exact queue until the custom read settles", async t => {
  const f = await mutationFixture(t);
  let enter!: () => void, finish!: (value: Buffer) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const release = new Promise<Buffer>(resolve => { finish = resolve; });
  const controller = new AbortController();
  let writes = 0;
  const edit = createEditToolDefinition(f.cwd, { operations: {
    async access() {},
    async readFile() { enter(); return release; },
    async writeFile() { writes++; },
  } });
  const stopped = assert.rejects(edit.execute("cancel", args, controller.signal, undefined, {} as never), /aborted/);
  await entered;
  controller.abort();
  let ran = false;
  const next = withFileMutationQueue(join(f.cwd, args.path), async () => { ran = true; });
  await withFileMutationQueue(join(f.cwd, "fixture"), async () => {});
  assert.equal(ran, false);
  finish(Buffer.from("before"));
  await Promise.all([stopped, next]);
  assert.equal(ran, true);
  assert.equal(writes, 0);
});
