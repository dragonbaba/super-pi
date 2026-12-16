import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";
import { BoundedMemorySelector, type BoundedSelectorItem } from "../packages/extensions/session-memory-manager/bounded-selector.ts";
import { formatTrashEntryLabel, selectBounded } from "../packages/extensions/session-memory-manager/index.ts";
import { inspectBashPermissionScope } from "../packages/extensions/resource-lifecycle-guard/permission-bash.ts";
import { inspectBashResourceLifecycle, inspectHighRiskBashMutation, isBlockingLifecycleReason } from "../packages/extensions/resource-lifecycle-guard/core.ts";
import { parseTimeoutInvocation } from "../packages/extensions/resource-lifecycle-guard/timeout-wrapper.ts";
import { INTEGER_SECONDS_PATTERN } from "../packages/extensions/resource-lifecycle-guard/regex.ts";
import { prepareShellAnalysis } from "../packages/extensions/resource-lifecycle-guard/shell-substitution.ts";
import { TOOL_CALL_ID_SANITIZE_PATTERN } from "../packages/ai/src/api/anthropic-messages-regex.ts";
import type { Terminal } from "../packages/tui/src/terminal.ts";
import { TuiAltScreen } from "../packages/tui/src/tui-alt-screen.ts";
import { getKeybindings } from "../packages/tui/src/keybindings.ts";
import { stripTerminalSequences } from "../packages/tui/src/utils.ts";

const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require("@xterm/headless") as {
  Terminal: new (options: Record<string, unknown>) => {
    write(data: string, callback?: () => void): void;
    resize(columns: number, rows: number): void;
    dispose(): void;
    buffer: { active: { length: number; getLine(index: number): { translateToString(trimRight: boolean): string } | undefined } };
  };
};

class CaptureTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private readonly emulator: InstanceType<typeof HeadlessTerminal>;
  private input: ((data: string) => void) | undefined;
  private resizeHandler: (() => void) | undefined;
  private frameCompletion: ((generation: number, error?: Error) => void) | undefined;
  private pending = 0;

  constructor(columns: number, rows: number) {
    this.columns = columns;
    this.rows = rows;
    this.emulator = new HeadlessTerminal({ columns, cols: columns, rows, scrollback: 1000, allowProposedApi: true });
  }

  start(input: (data: string) => void, resize: () => void): void { this.input = input; this.resizeHandler = resize; }
  stop(): void { this.input = undefined; this.resizeHandler = undefined; }
  async drainInput(): Promise<void> {}
  write(data: string, completion?: () => void): void {
    this.writes.push(data);
    this.pending++;
    this.emulator.write(data, () => { this.pending--; completion?.(); });
  }
  writeFrame(data: string, generation: number): void { this.write(data, () => this.frameCompletion?.(generation)); }
  setFrameWriteCompletionListener(listener: ((generation: number, error?: Error) => void) | undefined): void { this.frameCompletion = listener; }
  cancelFrameWrite(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}

  emit(data: string): void { this.input?.(data); }
  resizeTo(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.emulator.resize(columns, rows);
    this.resizeHandler?.();
  }
  async flush(): Promise<void> {
    for (let index = 0; index < 500 && this.pending > 0; index++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(this.pending, 0);
  }
  visible(): string[] {
    const lines: string[] = [];
    const buffer = this.emulator.buffer.active;
    for (let row = 0; row < this.rows; row++) lines.push(buffer.getLine(buffer.length - this.rows + row)?.translateToString(true) ?? "");
    return lines;
  }
  dispose(): void { this.emulator.dispose(); }
}

const theme = { bold: (value: string) => value, fg: (_tone: string, value: string) => value };
const keybindings = getKeybindings();

test("fixed regexes remain stateless across repeated and interleaved checks", () => {
  assert.equal(INTEGER_SECONDS_PATTERN.global, false);
  assert.equal(INTEGER_SECONDS_PATTERN.test("250"), true);
  assert.equal(INTEGER_SECONDS_PATTERN.test("200"), true);
  assert.equal(TOOL_CALL_ID_SANITIZE_PATTERN.global, true);
  assert.equal("a!b".replace(TOOL_CALL_ID_SANITIZE_PATTERN, "_"), "a_b");
  assert.equal(TOOL_CALL_ID_SANITIZE_PATTERN.lastIndex, 0);
  assert.equal("c?d".replace(TOOL_CALL_ID_SANITIZE_PATTERN, "_"), "c_d");
  assert.equal(TOOL_CALL_ID_SANITIZE_PATTERN.lastIndex, 0);
});

test("trash confirmation labels expose bounded session metadata instead of the internal basename", () => {
  const basename = "2026-09-21T05-30-00.000Z_12345678-1234-4123-8123-123456789abc_uuid_" + "very-long-internal-session-name-".repeat(20) + ".jsonl";
  const label = formatTrashEntryLabel({ name: basename, size: 8192, mtimeMs: Date.UTC(2026, 8, 21, 5, 30) }, 0);
  assert.match(label, /1\./);
  assert.match(label, /12345678/);
  assert.match(label, /8 KiB/);
  assert.doesNotMatch(label, /very-long-internal-session-name/);
  assert.ok(label.length < 100);
});
function confirmationItems(): Array<{ value: boolean; label: string; selectable?: boolean; detail?: string; dangerous?: boolean }> {
  return [
    { value: false, label: "very-long-session-file-name.jsonl", selectable: false, detail: "/tmp/synthetic/" + "长路径😀e\u0301/".repeat(50) },
    { value: true, label: "永久删除", dangerous: true },
    { value: false, label: "取消，保留全部回收文件" },
  ];
}

test("memory clean selector separates read-only browsing and defaults to cancel", async () => {
  let result: boolean | undefined = undefined;
  const selector = new BoundedMemorySelector("再次确认", confirmationItems(), theme, keybindings, (value) => { result = value; }, () => 24, 1);
  const initial = selector.render(40).join("\n");
  assert.match(initial, /取消/);
  assert.doesNotMatch(initial, /→ 永久删除/);
  assert.doesNotMatch(initial, /undefined/);
  selector.focused = true;
  await new Promise<void>((resolve) => setTimeout(resolve, 260));
  selector.render(40);
  selector.handleInput("\u001b[200~\n\u001b[201~");
  assert.equal(result, undefined);
  selector.render(40);
  await new Promise<void>((resolve) => setTimeout(resolve, 260));
  selector.handleInput("\r");
  assert.equal(result, false);
  assert.equal(selector.render(40).length, 0);
});

test("memory clean selector pages long action lists inside the overlay", async () => {
  let result: number | undefined;
  const items = Array.from({ length: 30 }, (_, index) => ({ value: index, label: `Session ${index}`, detail: `/tmp/synthetic/session-${index}.jsonl` }));
  const selector = new BoundedMemorySelector("选择 Session", items, theme, keybindings, value => { result = value; }, () => 24, 0);
  selector.focused = true;
  const first = selector.render(50).join("\n");
  assert.match(first, /操作 1-8\/30/);
  assert.ok(selector.render(50).length < 24);
  for (let index = 0; index < 29; index++) {
    selector.handleInput("\x1b[B");
    selector.render(50);
  }
  assert.match(selector.render(50).join("\n"), /操作 23-30\/30/);
  await new Promise<void>(resolve => setTimeout(resolve, 270));
  selector.handleInput("\r");
  assert.equal(result, 29);
  assert.equal((selector as any).items.length, 0);
});

test("session checkboxes exclude occupied rows and delete only checked values with no render-time occupancy reads", async () => {
  let result: number[] | undefined, checks = 0;
  const occupied = new Set([1]);
  const selector = new BoundedMemorySelector("Session", [
    { value: 0, label: "first", detail: "/synthetic/first.jsonl" },
    { value: 1, label: "busy", disabled: true },
    { value: 2, label: "last" },
  ], theme, keybindings, undefined, () => 24);
  selector.enableMultiSelect(value => { result = value; }, value => { checks++; return !occupied.has(value); });
  selector.focused = true;
  selector.render(60);
  await new Promise<void>(resolve => setTimeout(resolve, 270));
  selector.handleInput("\x1b[3~");
  assert.equal(result, undefined, "empty selection must not delete the cursor row");
  selector.handleInput(" ");
  selector.handleInput("\x1b[3~");
  assert.equal(result, undefined, "checkbox change must be rendered before deletion");
  const selectedFrame = selector.render(60);
  for (let frame = 0; frame < 100; frame++) assert.deepEqual(selector.render(60), selectedFrame);
  assert.equal(checks, 1, "render must not query occupancy");
  selector.handleInput("\x1b[B"); selector.render(60); selector.handleInput(" ");
  assert.match(selector.render(60).join("\n"), /使用中.*busy/);
  selector.handleInput("\x1b[B"); selector.render(60); selector.handleInput(" ");
  selector.render(60);
  occupied.add(2);
  selector.handleInput(" ");
  assert.match(selector.render(60).join("\n"), /已选 1/);
  occupied.delete(2);
  selector.handleInput(" "); selector.render(60);
  selector.handleInput("\r"); assert.equal(result, undefined, "Enter does not delete in checkbox mode");
  await new Promise<void>(resolve => setTimeout(resolve, 270));
  selector.handleInput("\x1b[3~");
  assert.deepEqual(result, [0, 2]);
  assert.equal((selector as any).items.length, 0);
  assert.equal((selector as any).submitChecked, undefined);
  assert.equal((selector as any).canCheck, undefined);
  assert.equal((selector as any).detailLines.length, 0);
});

test("memory clean selector retains raw Enter with incomplete keybindings", async () => {
  let result: boolean | undefined;
  const incomplete = {
    matches: (data: string, key: string) => key === "tui.select.cancel" && data === "\x1b",
    getKeys: keybindings.getKeys.bind(keybindings),
  };
  const selector = new BoundedMemorySelector("确认", confirmationItems(), theme, incomplete, value => { result = value; }, () => 22, 2);
  selector.focused = true;
  selector.render(40);
  await new Promise<void>(resolve => setTimeout(resolve, 270));
  selector.handleInput("\r");
  assert.equal(result, false);
});
test("memory clean selector keeps a fixed detail area and bounds narrow windows", () => {
  const selector = new BoundedMemorySelector("再次确认", confirmationItems(), theme, keybindings, () => {}, () => 24, 0);
  selector.focused = true;
  const firstHeight = selector.render(40).length;
  selector.handleInput("\t");
  const browseHeight = selector.render(40).length;
  selector.handleInput("\x1b[B");
  const nextHeight = selector.render(40).length;
  assert.equal(firstHeight, browseHeight, "focus changes keep the overlay geometry stable");
  assert.equal(browseHeight, nextHeight);
  assert.ok(selector.render(10).every((line) => stripTerminalSequences(line).length <= 10));
  const tight = new BoundedMemorySelector("再次确认", confirmationItems(), theme, keybindings, () => {}, () => 11, 1);
  assert.ok(tight.render(40).length <= 11);
  const small = new BoundedMemorySelector("再次确认", confirmationItems(), theme, keybindings, () => {}, () => 7, 1);
  small.focused = true;
  const compact = small.render(40);
  assert.ok(compact.length <= 7);
  assert.match(compact.join(""), /操作/);
  assert.doesNotMatch(compact.join(""), /放大窗口/);
});

test("ordinary Alt child frames stay bounded while toggling a selector", async () => {
  const terminal = new CaptureTerminal(50, 24);
  const alt = new TuiAltScreen(terminal, true);
  const selector = new BoundedMemorySelector("清理", confirmationItems(), theme, keybindings, () => {}, () => 22, 1);
  const background = {
    render: () => Array.from({ length: 6 }, (_, index) => `BG-${index.toString().padStart(2, "0")} status 彩色输出 😀`),
    invalidate: () => {},
  };
  alt.addChild(background);
  alt.addChild(selector);
  alt.setFocus(selector);
  alt.start();
  await terminal.flush();
  alt.renderNow(true);
  await terminal.flush();
  let browseFrames = 0;
  let actionFrames = 0;
  for (let index = 0; index < 100; index++) {
    terminal.emit("\t");
    await new Promise<void>(resolve => setTimeout(resolve, 5));
    alt.renderNow(true);
    selector.render(50);
    await terminal.flush();
    const expectedBrowse = index % 2 === 0;
    assert.equal((selector as any).focus, expectedBrowse ? "browse" : "actions");
    assert.match(terminal.writes[terminal.writes.length - 1] ?? "", /所选文件详情/);
    if (expectedBrowse) browseFrames++; else actionFrames++;
  }
  assert.deepEqual([browseFrames, actionFrames], [50, 50]);
  assert.ok(terminal.writes.length > 1);
  assert.ok((terminal.visible().join("\n").match(/synthetic/g) ?? []).length <= 1);
  assert.ok(terminal.writes.length < 500);
  const visible = terminal.visible();
  assert.match(visible.join("\n"), /BG-\d{2}/);
  const popupStart = visible.findIndex(line => line.includes("清理"));
  assert.ok(popupStart >= 0 && visible.slice(popupStart).every(line => !line.includes("BG-")));
  terminal.resizeTo(30, 14);
  alt.renderNow(true);
  await terminal.flush();
  alt.stop();
  selector.dispose();
  assert.equal((selector as any).items.length, 0);
  assert.equal((selector as any).detailLines.length, 0);
  assert.equal((selector as any).done, undefined);
  assert.equal((selector as any).getAvailableRows, undefined);
  terminal.dispose();
});

async function runProductionOverlayFixture(
  columns: number,
  rows: number,
  count: number,
): Promise<{ before: string[]; opened: string[]; toggled: string[]; resized: string[]; closed: string[]; writes: number }> {
  const terminal = new CaptureTerminal(columns, rows);
  const screen = new TuiAltScreen(terminal, true);
  const background = {
    render: () => Array.from({ length: rows }, (_, index) => `\x1b[38;5;${index % 8 + 30}mBG-${index.toString().padStart(2, "0")} 背景中文😀e\u0301 ${"x".repeat(index % 11)}\x1b[0m`),
    invalidate: () => {},
  };
  screen.addChild(background);
  screen.start();
  await terminal.flush();
  screen.renderNow(true);
  await terminal.flush();
  const before = terminal.visible();
  assert.match(before.join("\n"), /BG-00/);

  const items: Array<BoundedSelectorItem<boolean>> = Array.from({ length: count }, (_, index) => ({
    value: false,
    label: `2026/09/${String(index + 1).padStart(2, "0")} · ${index + 1} KiB · ID:${String(index).padStart(4, "0")}`,
    description: "待永久删除",
    detail: `C:\\synthetic\\回收\\${"长路径😀e\u0301\\".repeat(12)}session-${index}.jsonl`,
    selectable: false,
  }));
  items.push({ value: true, label: "永久删除以上候选", description: "不可恢复", dangerous: true });
  items.push({ value: false, label: "取消，保留全部回收文件" });
  const host = {
    custom: async (factory: any, options: any): Promise<unknown> => new Promise((resolve) => {
      let component: any;
      let handle: { hide(): void } | undefined;
      const done = (value: unknown) => {
        handle?.hide();
        component?.dispose?.();
        resolve(value);
      };
      component = factory(screen, theme, keybindings, done);
      handle = screen.showOverlay(component, options.overlayOptions);
      screen.setFocus(component);
      screen.requestRender();
    }),
  };
  const select = selectBounded({ ui: host } as any, "清理 Session\n确认候选", items, items.length - 1);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await terminal.flush();
  screen.renderNow(true);
  await terminal.flush();
  const opened = terminal.visible();
  assert.match(opened.join("\n"), /所选文件详情/);
  assert.match(opened.join("\n"), /永久删除/);
  const backgroundRows = opened.filter(line => /BG-\d{2}/.test(line));
  assert.ok(backgroundRows.length > 0 && backgroundRows.length < rows, `overlay should cover a bounded screen rectangle: ${backgroundRows.length}/${rows}`);
  const popupRow = opened.find(line => line.includes("清理 Session"));
  assert.ok(popupRow);
  assert.doesNotMatch(popupRow, /BG-\d{2}/);

  terminal.emit("\t");
  terminal.emit("\x1b[B");
  terminal.emit("\x1b[6~");
  terminal.emit("\x1b[C");
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  screen.renderNow(true);
  await terminal.flush();
  const toggled = terminal.visible();
  assert.match(toggled.join("\n"), /已折叠|所选文件详情/);

  terminal.resizeTo(30, 14);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  screen.renderNow(true);
  await terminal.flush();
  const resized = terminal.visible();
  assert.ok(resized.every(line => stripTerminalSequences(line).length <= 30));
  terminal.emit("\x1b");
  const result = await select;
  assert.equal(result, undefined);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  screen.renderNow(true);
  await terminal.flush();
  const closed = terminal.visible();
  assert.match(closed.join("\n"), /BG-\d{2}/);
  assert.equal(closed.filter(line => /^BG-\d{2}/.test(line)).length, 14);
  assert.doesNotMatch(closed.join("\n"), /所选文件详情|永久删除以上候选/);

  const reopened = selectBounded({ ui: host } as any, "清理 Session", items, items.length - 1);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await terminal.flush();
  terminal.emit("\x1b");
  assert.equal(await reopened, undefined);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await screen.dispose();
  return { before, opened, toggled, resized, closed, writes: terminal.writes.length };
}

test("production session clean uses a real bounded overlay and restores screen cells", async () => {
  const alt = await runProductionOverlayFixture(50, 24, 4);
  const one = await runProductionOverlayFixture(60, 20, 1);
  const many = await runProductionOverlayFixture(90, 30, 30);
  for (const snapshot of [alt, one, many]) {
    assert.ok(snapshot.writes > 4);
    assert.equal(snapshot.closed.filter(line => line.includes("永久删除以上候选")).length, 0);
  }
  console.log(JSON.stringify({ screenModel: "xterm-headless", alt: alt.opened.slice(0, 8) }));
});

const commandOne = "cd /d && timeout 250 find . -maxdepth 5 -type d -iname \"*封神*\" 2>/dev/null | head -20";
const commandTwo = "cd /d && timeout 250 find . -maxdepth 5 -type d -iname \"*216*\" 2>/dev/null | head -15; echo \"=== 8385 ===\"; timeout 200 find . -maxdepth 5 -type d -iname \"*8385*\" 2>/dev/null | head -10";

test("GNU timeout literals are recognized without probing or rewriting", () => {
  assert.deepEqual(parseTimeoutInvocation(["timeout", "250", "find", "."], 0), { supported: true, commandIndex: 2, seconds: 250 });
  assert.equal(parseTimeoutInvocation(["timeout", "0", "find"], 0).supported, false);
  assert.equal(parseTimeoutInvocation(["timeout", "--", "250", "find"], 0).supported, false);
  assert.equal(inspectBashResourceLifecycle({ command: commandOne }), undefined);
  assert.equal(inspectBashResourceLifecycle({ command: commandTwo }), undefined);
  const scope = inspectBashPermissionScope({ command: commandOne }, process.cwd());
  assert.equal(scope?.kind, "read-only");
});

test("mutation scans cover compact output redirection forms", () => {
  for (const command of ["echo data >> important.log", "echo data 1> important.log", "echo data 2>>important.log"]) {
    const scan = inspectHighRiskBashMutation({ command }, process.cwd());
    assert.ok(scan?.primitives.includes("output_redirection"), command);
    assert.ok(scan?.targets.some(target => target.endsWith("important.log")), command);
    const scope = inspectBashPermissionScope({ command }, process.cwd());
    assert.equal(scope?.kind, "known-mutation", command);
    assert.ok(scope?.primitives.includes("output_redirection"), command);
  }
  assert.equal(inspectHighRiskBashMutation({ command: "echo diagnostic 2>/dev/null" }, process.cwd()), undefined);
  const duplicatedFd = inspectHighRiskBashMutation({ command: "echo diagnostic 2>&1" }, process.cwd());
  assert.equal(duplicatedFd, undefined);
  assert.equal(inspectBashPermissionScope({ command: "echo diagnostic 2>&1" }, process.cwd())?.kind, "read-only");
  assert.equal(inspectHighRiskBashMutation({ command: 'echo "literal > text"' }, process.cwd()), undefined);
  assert.equal(inspectBashPermissionScope({ command: 'echo "literal >> text"' }, process.cwd())?.kind, "read-only");

  for (const command of ["echo data > $OUT", "echo data >> dir/$OUT", "echo data 1> \"$OUT\""]) {
    const scan = inspectHighRiskBashMutation({ command }, process.cwd());
    assert.equal(scan?.dynamicScope, true, command);
    assert.equal(scan?.unverifiableScope, true, command);
    assert.equal(scan?.targets.length, 0, command);
    const scope = inspectBashPermissionScope({ command }, process.cwd());
    assert.equal(scope?.dynamicScope, true, command);
    assert.equal(scope?.unverifiableScope, true, command);
    assert.equal(scope?.targets.length, 0, command);
  }
});

test("redirection analysis keeps arithmetic and heredoc data out of file targets", () => {
  for (const arithmetic of ["printf '%s\\n' $((8 >> 1))", 'printf "%s\\n" "$((8 >> 1))"', "printf '%s\\n' $((8 << 1))"]) {
    assert.equal(inspectBashResourceLifecycle({ command: arithmetic }), undefined);
    assert.equal(inspectHighRiskBashMutation({ command: arithmetic }, process.cwd()), undefined);
    assert.equal(inspectBashPermissionScope({ command: arithmetic }, process.cwd())?.kind, "read-only");
  }

  const quotedHere = "cat <<'EOF'\nliteral > victim.txt\nliteral >> other.txt\nliteral 1> third.txt\nliteral 2>> fourth.txt\nliteral => compare\nEOF";
  assert.equal(inspectBashResourceLifecycle({ command: quotedHere }), undefined);
  const hereMutation = inspectHighRiskBashMutation({ command: quotedHere }, process.cwd());
  assert.equal(hereMutation, undefined, "bounded cat input is literal data, not shell redirection");
  const herePermission = inspectBashPermissionScope({ command: quotedHere }, process.cwd());
  assert.equal(herePermission?.kind, "opaque-script");
  assert.equal(herePermission?.targets.length, 0);
  assert.ok(herePermission?.primitives.includes("stdin_data:cat"));
  assert.equal(herePermission?.unverifiableScope, true, "data still needs opaque authorization");
  assert.equal(inspectBashResourceLifecycle({ command: quotedHere.replace("cat <<", "cat -n <<") }), undefined);

  const multipleHere = "cat <<A <<B\nbody > one.txt\nA\nbody >> two.txt\nB";
  assert.equal(inspectHighRiskBashMutation({ command: multipleHere }, process.cwd()), undefined);
  assert.equal(inspectBashPermissionScope({ command: multipleHere }, process.cwd())?.targets.length, 0);

  const followingWrite = "cat <<'EOF'\nliteral > victim.txt\nEOF\necho x > after.txt";
  const followingMutation = inspectHighRiskBashMutation({ command: followingWrite }, process.cwd());
  assert.ok(followingMutation?.targets.some(target => target.endsWith("after.txt")));
  assert.equal(followingMutation?.targets.some(target => target.endsWith("victim.txt")), false);
  assert.ok(inspectBashPermissionScope({ command: followingWrite }, process.cwd())?.primitives.includes("output_redirection"));

  const nested = "cat <<EOF\n$(echo nested > nested.txt)\nEOF";
  const nestedMutation = inspectHighRiskBashMutation({ command: nested }, process.cwd());
  assert.ok(nestedMutation?.targets.some(target => target.endsWith("nested.txt")));
  assert.ok(inspectBashPermissionScope({ command: nested }, process.cwd())?.targets.some(target => target.endsWith("nested.txt")));

  const timeoutHere = "timeout 250 cat <<'EOF'\nliteral > victim.txt\nEOF\necho x > timeout-after.txt";
  const timeoutMutation = inspectHighRiskBashMutation({ command: timeoutHere }, process.cwd());
  assert.ok(timeoutMutation?.targets.some(target => target.endsWith("timeout-after.txt")));
  assert.equal(timeoutMutation?.targets.some(target => target.endsWith("victim.txt")), false);
});

test("heredoc analysis preserves real declaration-line and following-command redirections", () => {
  const cases = [
    ["before", "cat > before.txt <<'EOF'\npayload > body.txt\nEOF", ["before.txt"]],
    ["after", "cat <<'EOF' > after.txt\npayload > body.txt\nEOF", ["after.txt"]],
    ["both", "cat > before.txt <<'EOF' > after.txt\npayload >> body.txt\nEOF", ["before.txt", "after.txt"]],
    ["sibling", "cat <<'EOF'; echo data > sibling.txt\npayload\nEOF", ["sibling.txt"]],
    ["pipe", "cat <<'EOF' | cat > pipe.txt\npayload > body.txt\nEOF", ["pipe.txt"]],
    ["multiple", "cat <<A > first.txt <<B > second.txt\nbody > first-body.txt\nA\nbody > second-body.txt\nB", ["first.txt", "second.txt"]],
    ["timeout", "timeout 250 cat <<'EOF' > timeout.txt; echo data > timeout-sibling.txt\npayload\nEOF", ["timeout.txt", "timeout-sibling.txt"]],
    ["after-delimiter", "cat <<'EOF'\npayload > body.txt\nEOF\necho data > after.txt", ["after.txt"]],
  ] as const;

  for (const [name, command, expectedTargets] of cases) {
    const view = prepareShellAnalysis(command);
    for (const target of expectedTargets) assert.match(view.command, new RegExp(target.replace(".", "\\.")), name);
    const mutation = inspectHighRiskBashMutation({ command }, process.cwd());
    const permission = inspectBashPermissionScope({ command }, process.cwd());
    for (const target of expectedTargets) {
      assert.ok(mutation?.targets.some(candidate => candidate.endsWith(target)), `${name}: mutation ${target}`);
      assert.ok(permission?.targets.some(candidate => candidate.endsWith(target)), `${name}: permission ${target}`);
    }
    assert.ok(mutation?.primitives.includes("output_redirection"), `${name}: mutation classification`);
    assert.equal(permission?.kind, "opaque-script", `${name}: permission classification`);
    assert.equal(inspectBashResourceLifecycle({ command }), undefined, `${name}: lifecycle classification`);
  }

  const quotedBody = "cat <<'EOF'\nliteral > fake.txt\nliteral >> fake-two.txt\nEOF";
  assert.equal(inspectHighRiskBashMutation({ command: quotedBody }, process.cwd()), undefined);
  assert.equal(inspectBashPermissionScope({ command: quotedBody }, process.cwd())?.targets.length, 0);

  const nested = "cat <<EOF\n$(echo nested > nested.txt)\nEOF";
  assert.ok(inspectHighRiskBashMutation({ command: nested }, process.cwd())?.targets.some(target => target.endsWith("nested.txt")));
  assert.ok(inspectBashPermissionScope({ command: nested }, process.cwd())?.targets.some(target => target.endsWith("nested.txt")));

  const tabHere = "cat <<-EOF\n\tpayload > fake-tab.txt\n\tEOF\necho data > after-tab.txt";
  assert.ok(inspectHighRiskBashMutation({ command: tabHere }, process.cwd())?.targets.some(target => target.endsWith("after-tab.txt")));
  assert.equal(inspectHighRiskBashMutation({ command: tabHere }, process.cwd())?.targets.some(target => target.endsWith("fake-tab.txt")), false);

  const dynamicDelimiter = "cat <<$TAG\npayload > unknown-body.txt\n$TAG\necho data > after-unknown.txt";
  const dynamicView = prepareShellAnalysis(dynamicDelimiter);
  assert.equal(dynamicView.uncertain, true);
  assert.ok(inspectHighRiskBashMutation({ command: dynamicDelimiter }, process.cwd())?.contextUncertain);
  assert.equal(inspectBashPermissionScope({ command: dynamicDelimiter }, process.cwd())?.kind, "opaque-script");
});

test("focused benchmark separates ordinary, sampling, and lifecycle measurement", () => {
  const benchmark = "./scripts/bench/session-clean-timeout-boundaries.ts";
  const runJson = (args: string[], script?: string): { metrics: Record<string, number>; observations: Record<string, unknown> } => {
    const output = script === undefined
      ? execFileSync(process.execPath, ["--expose-gc", "--experimental-strip-types", benchmark, ...args], { cwd: process.cwd(), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
      : execFileSync(process.execPath, ["--expose-gc", "--experimental-strip-types", "--input-type=module", "--eval", script], { cwd: process.cwd(), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(output) as { metrics: Record<string, number>; observations: Record<string, unknown> };
  };
  const ordinary = runJson([], "globalThis.gc=()=>{throw new Error('ordinary benchmark called explicit gc')}; process.argv=[process.argv[0],'bench','--warmup','1','--runs','1','--iterations','1']; await import('./scripts/bench/session-clean-timeout-boundaries.ts')");
  assert.match(String(ordinary.observations.timing), /ordinary fixture timing/);
  assert.equal("postGcHeapDeltaBytes" in ordinary.metrics, false);
  assert.equal("selectorWeakOwnerReleasedCount" in ordinary.metrics, false);
  assert.ok(ordinary.metrics.selectorMaximumCacheLines >= ordinary.metrics.selectorFinalCacheLines);
  assert.ok(ordinary.metrics.selectorMaximumVisibleDetailRows > 0);
  assert.equal(ordinary.metrics.selectorOccupancyChecks, 2);
  assert.equal(ordinary.metrics.selectorReleasedFieldCount, 12);

  const sampled = runJson(["--warmup", "1", "--runs", "1", "--iterations", "1", "--sample"]);
  assert.match(String(sampled.observations.sampling), /selector and shell phases sampled separately/);
  assert.ok(sampled.metrics.selectorSampledNodeCount > 0);
  assert.ok(sampled.metrics.shellSampledNodeCount > 0);
  assert.equal("postGcHeapDeltaBytes" in sampled.metrics, false);
  assert.equal(sampled.observations.includeObjectsCollectedByMinorOrMajorGC, true);

  const lifecycle = runJson(["--warmup", "1", "--runs", "1", "--iterations", "1", "--lifecycle"]);
  assert.match(String(lifecycle.observations.lifecycle), /three bounded GC turns/);
  assert.equal(lifecycle.metrics.selectorWeakOwnerReleasedCount, 2);
  assert.equal(lifecycle.metrics.selectorInitialDetailCacheReleasedCount, 2);
  assert.equal(lifecycle.metrics.selectorResizedDetailCacheReleasedCount, 2);
  assert.equal(typeof lifecycle.metrics.postGcHeapDeltaBytes, "number");
});
test("timeout scan continues into dangerous inner commands and preserves command boundaries", () => {
  const cases = [
    "timeout 250 find . -delete",
    "timeout 250 find . -exec rm -rf {} +",
    "timeout 250 rm -rf ./synthetic",
    "timeout 250 node -e \"require('fs').rmSync('./synthetic', {recursive:true})\"",
    "timeout 250 find . -type f > output.txt",
  ];
  for (const command of cases) {
    const lifecycle = inspectBashResourceLifecycle({ command });
    assert.equal(typeof lifecycle, "undefined", command);
    const scan = inspectHighRiskBashMutation({ command }, process.cwd());
    assert.ok(scan?.primitives.length || scan?.unverifiableScope, command);
  }
  assert.equal(inspectBashPermissionScope({ command: "timeout 250 find . -delete" }, process.cwd())?.kind, "known-mutation");

  for (const command of ["timeout 250 sudo rm -rf ./synthetic", "timeout 250 env rm -rf ./synthetic"]) {
    const mutation = inspectHighRiskBashMutation({ command }, process.cwd());
    assert.ok(mutation?.primitives.includes("rm_recursive"), command);
    assert.ok(mutation?.targets.some(target => target.endsWith("synthetic")), command);
    const scope = inspectBashPermissionScope({ command }, process.cwd());
    assert.equal(scope?.kind, "known-mutation", command);
    assert.ok(scope?.primitives.includes("rm"), command);
    assert.ok(scope?.targets.some(target => target.endsWith("synthetic")), command);
  }

  const findMutation = inspectHighRiskBashMutation({ command: "find /tmp -type f -delete" }, process.cwd());
  assert.ok(findMutation?.targets.some(target => target.endsWith("tmp")));
  assert.equal(findMutation?.targets.some(target => target.endsWith(`${process.cwd()}\\f`)), false);
  const findScope = inspectBashPermissionScope({ command: "find /tmp -type f -delete" }, process.cwd());
  assert.ok(findScope?.targets.some(target => target.endsWith("tmp")));
  assert.equal(findScope?.targets.some(target => target.endsWith(`${process.cwd()}\\f`)), false);
});

test("timeout keeps unsupported, dynamic, nested and Windows cases conservative", () => {
  for (const command of ["timeout --foreground 250 find .", "timeout 0 find .", "timeout $LIMIT find .", "timeout 250 $PROGRAM .", "timeout.exe 250 find .", "timeout 1 timeout 2 timeout 3 timeout 4 timeout 5 find ."]) {
    const lifecycle = inspectBashResourceLifecycle({ command });
    assert.ok(lifecycle); assert.equal(isBlockingLifecycleReason(lifecycle), false);
  }
});

test("fragmented paste and repeat confirmations cannot approve; navigation repeats remain usable", async () => {
  let calls = 0;
  let result: boolean | undefined;
  const selector = new BoundedMemorySelector("清理", confirmationItems(), theme, keybindings,
    value => { calls++; result = value; }, () => 22, 1);
  selector.focused = true;
  selector.render(40);
  selector.handleInput("\x1b[A");
  selector.render(40);
  await new Promise<void>(resolve => setTimeout(resolve, 170));
  assert.equal((selector as any).actionIndex, 0);
  for (const fragment of ["\x1b[20", "0~", "\r", "pasted", "\x1b[20", "1~", "\r"]) selector.handleInput(fragment);
  assert.equal(calls, 0);
  selector.render(40);
  assert.match(selector.render(40).join("\n"), /→ 取消/);
  selector.handleInput("\x1b[A");
  selector.render(40);
  await new Promise<void>(resolve => setTimeout(resolve, 270));
  selector.handleInput("\x1b[13;1:2u");
  assert.equal(calls, 0);
  selector.handleInput("\x1b[1;1:2B");
  assert.equal((selector as any).actionIndex, 1, "repeated down navigates to cancel");
  selector.render(40);
  selector.handleInput("\x1b[A");
  selector.render(40);
  await new Promise<void>(resolve => setTimeout(resolve, 170));
  selector.handleInput("\r");
  selector.handleInput("\r");
  assert.equal(calls, 1);
  assert.equal(result, true);
  assert.equal((selector as any).items.length, 0);
});

test("detail cache reuses same path across action focus and releases on cancellation", () => {
  const selector = new BoundedMemorySelector("清理", confirmationItems(), theme, keybindings, () => {}, () => 22, 1);
  selector.focused = true;
  selector.render(40);
  selector.handleInput("\t");
  const first = selector.render(40);
  const cache = (selector as any).detailLines;
  const initialWraps = (selector as any).detailWrapCount;
  assert.ok(initialWraps > 0);
  for (let index = 0; index < 100; index++) {
    assert.deepEqual(selector.render(40), first);
    assert.equal((selector as any).detailWrapCount, initialWraps);
    selector.handleInput("\t");
    assert.match(selector.render(40).join("\n"), /synthetic/);
    assert.equal((selector as any).detailWrapCount, initialWraps);
    selector.handleInput("\t");
    selector.render(40);
    assert.strictEqual((selector as any).detailLines, cache);
    assert.equal((selector as any).detailWrapCount, initialWraps);
  }
  selector.render(30);
  assert.notEqual((selector as any).detailLines, cache);
  assert.equal((selector as any).detailWrapCount, initialWraps + 1);
  const other = new BoundedMemorySelector("清理", confirmationItems(), theme, keybindings, () => {}, () => 22, 1);
  other.focused = true;
  other.render(40);
  other.handleInput("\t");
  other.render(40);
  assert.notStrictEqual((other as any).detailLines, (selector as any).detailLines);
  other.dispose();
  selector.handleInput("\x1b");
  assert.equal((selector as any).done, undefined);
  assert.equal((selector as any).detailLines.length, 0);
  assert.equal((selector as any).detailText, undefined);
});
