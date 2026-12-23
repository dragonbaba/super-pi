import assert from "node:assert/strict";
import test from "node:test";
import { inspectPowerShellPermissionScope } from "../packages/coding-agent/src/core/shell-policy/permission-powershell.ts";
import {
  canShareShellReadLease, classifyHostShellCommand, findNonReadOnlyShellSegment, HOST_SHELL_FILE_COMMANDS, HOST_SHELL_OTHER, HOST_SHELL_READ_ONLY, HOST_SHELL_UNVERIFIED_FILE, readOnlyShellCounters,
} from "../packages/coding-agent/src/core/shell-policy/readonly-command.ts";
import { ShellAnalysisOwner } from "../packages/coding-agent/src/core/shell-policy/shell-analysis.ts";
import { bashLexerCounters } from "../packages/coding-agent/src/core/shell-policy/syntax/bash.ts";
import { windowsLexerCounters } from "../packages/coding-agent/src/core/shell-policy/syntax/windows.ts";
import { isSafeCommand } from "../packages/plan-mode/src/tool-policy.ts";

test("Bash: listed readers joined by lists and pipes are read-only; the first other segment is reported as written", () => {
  for (const command of [
    "ls -la", "git status && git log --oneline -5", "rg -n foo src | head -20", "cat a.txt; wc -l b.txt\nls",
    "grep -i todo *.ts 2>/dev/null", "cd sub && git diff --stat 2>&1 | tail -3", "find . -name '*.ts' -type f",
    "git branch --list 'feat/*'", "sed -n 1,20p notes.md", "sort < input.txt", "git rev-parse HEAD",
  ]) assert.equal(findNonReadOnlyShellSegment("bash", command), undefined, command);
  for (const [command, blocked] of [
    ["ls && rm -rf dist", "rm -rf dist"], ["echo hi > out.txt", "echo hi > out.txt"], ["cat \"$FILE\"", "cat \"$FILE\""],
    ["echo $(rm x)", "echo $(rm x)"], ["PAGER=less git log", "PAGER=less git log"], ["ls; (cd x && ls)", "cd x"], ["sleep 1 &", "sleep 1"],
    ["find . -name x -delete", "find . -name x -delete"], ["sort -o out.txt in.txt", "sort -o out.txt in.txt"], ["git branch topic", "git branch topic"],
    ["sed -i s/a/b/ f", "sed -i s/a/b/ f"], ["cat <<EOF\nx\nEOF", "cat <<EOF"], ["git describe", "git describe"],
    // A brace list expands into options and operands the checks would never see.
    ["find . -{print,delete}", "find . -{print,delete}"], ["uniq {in,out}.txt", "uniq {in,out}.txt"],
    // Two matching files make `uniq *.txt` write the second; `tsc -i` is --incremental and writes .tsbuildinfo.
    ["uniq *.txt", "uniq *.txt"], ["tsc -i --noEmit -p .", "tsc -i --noEmit -p ."],
    // A later `--no-list` turns the operand back into a new branch name.
    ["git branch --list --no-list topic", "git branch --list --no-list topic"],
  ]) assert.equal(findNonReadOnlyShellSegment("bash", command), blocked, command);
  assert.equal(findNonReadOnlyShellSegment("bash", "echo 'open"), "echo 'open");
  assert.equal(findNonReadOnlyShellSegment("bash", "  "), "(empty command)");
  // Plan mode's opt-in subcommands widen the list only for the named ones.
  assert.equal(findNonReadOnlyShellSegment("bash", "git describe --tags", { git: ["describe"] }), undefined);
  assert.equal(isSafeCommand("gh pr view 1 --json title"), false);
  assert.equal(isSafeCommand("gh pr view 1 --json title", { gh: ["pr view"] }), true);
});

test("host reads and shared leases recognize literal Bash path lists while Plan keeps its own policy", () => {
  const search = "rg -n 'def |class ' tools/{one,two}.py";
  const command = "ls src; " + search + " | head -12";
  const before = bashLexerCounters.lexes;
  assert.equal(canShareShellReadLease("bash", command), true);
  assert.equal(bashLexerCounters.lexes - before, 1);
  assert.equal(findNonReadOnlyShellSegment("bash", command), search);
  assert.equal(classifyHostShellCommand("bash", command), HOST_SHELL_READ_ONLY);
  assert.equal(isSafeCommand(command), false);
  for (const operand of ["-{a,b}/file", "{dir,other}/a", "*/{a,b}", "~/dir/{a,b}", "src/{a,$b}", "src/{a,$(pwd)}"]) {
    assert.equal(canShareShellReadLease("bash", "rg key " + operand), false, operand);
    assert.equal(classifyHostShellCommand("bash", "rg key " + operand), HOST_SHELL_OTHER, operand);
  }
});

test("PowerShell: file readers, formatters and listed programs are read-only; code, providers and writes are not", () => {
  for (const command of [
    "Get-ChildItem -Recurse *.ts | Select-Object -First 5", "Get-Content a.txt 2>&1 | Select-String TODO", "git status; rg foo",
    "Get-ChildItem > $null", "cd src; ls", "Get-ChildItem C:\\work\\proj",
  ]) assert.equal(findNonReadOnlyShellSegment("powershell", command), undefined, command);
  for (const [command, blocked] of [
    ["Get-ChildItem; Remove-Item x", "Remove-Item x"], ["Get-Content $env:FILE", "Get-Content $env:FILE"], ["Get-Item (Join-Path a b)", "Get-Item"],
    ["Get-ChildItem | ForEach-Object { Remove-Item $_ }", "ForEach-Object { Remove-Item $_ }"], ["Get-Content x > out.txt", "Get-Content x > out.txt"],
    ["Get-ChildItem env:", "Get-ChildItem env:"],
    // The native sort.exe writes its `/o` file; only the Sort-Object alias `sort` is listed.
    ["sort.exe input.txt /o output.txt", "sort.exe input.txt /o output.txt"],
  ]) assert.equal(findNonReadOnlyShellSegment("powershell", command), blocked, command);
  // A subexpression body is a script of its own; the whole command is reported.
  assert.equal(findNonReadOnlyShellSegment("powershell", "Write-Output $(Remove-Item x)"), "Write-Output $(Remove-Item x)");
});

test("the PowerShell permission scope and the read-only judgment share one table per authorization", () => {
  const command = "git status; Get-ChildItem -Recurse | Select-Object -First 3", owner = new ShellAnalysisOwner(command, process.cwd(), 1);
  const lexes = windowsLexerCounters.lexes, judgments = readOnlyShellCounters.judgments;
  try {
    assert.equal(inspectPowerShellPermissionScope({ command }, process.cwd(), owner)?.kind, "read-only");
    assert.equal(findNonReadOnlyShellSegment("powershell", command, undefined, owner), undefined);
  } finally { owner.release(); }
  assert.equal(readOnlyShellCounters.judgments - judgments, 2);
  assert.equal(windowsLexerCounters.lexes - lexes, 1);
  assert.equal(owner.size, 0);
});

test("host-restricted classification: readers, listed file commands with literal operands, and everything else", () => {
  for (const [tool, command, expected] of [
    ["bash", "git status && ls -la 2>/dev/null", HOST_SHELL_READ_ONLY],
    ["bash", "mkdir -p build && echo ok > build/log.txt && cp a.txt build/", HOST_SHELL_FILE_COMMANDS],
    // A copy or move may bring a link to a new path, so no file command may follow it.
    ["bash", "cp -r source copied; echo changed > copied/link", HOST_SHELL_OTHER], ["powershell", "Move-Item a b; Set-Content b/x y", HOST_SHELL_OTHER],
    ["powershell", "Remove-Item old.txt; Get-ChildItem | Select-Object -First 3", HOST_SHELL_FILE_COMMANDS],
    // Unknown programs, dynamic operands, provider paths and nested scripts are not file commands.
    ["bash", "rm a.txt && npm test", HOST_SHELL_OTHER], ["bash", "rm \"$TARGET\"", HOST_SHELL_OTHER], ["bash", "echo x > \"$OUT\"", HOST_SHELL_OTHER],
    // Options that move or add writes the analysis does not see (`cp -t DIR`, backups, links).
    ["bash", "cp -t /outside a.txt b.txt", HOST_SHELL_OTHER], ["bash", "cp --target-directory=/outside a.txt b.txt", HOST_SHELL_OTHER],
    ["bash", "mv -b a.txt b.txt", HOST_SHELL_OTHER], ["bash", "touch -r /outside/ref a.txt", HOST_SHELL_OTHER], ["bash", "rmdir -p a/b", HOST_SHELL_OTHER], ["bash", "rm -rf -- build", HOST_SHELL_FILE_COMMANDS],
    // PowerShell targets resolve against the starting location; links would redirect later writes.
    ["powershell", "Set-Location C:/outside; Set-Content report.txt changed", HOST_SHELL_OTHER],
    ["powershell", "Set-Location C:/outside > log.txt; Set-Content report.txt changed", HOST_SHELL_OTHER], ["powershell", "Remove-Item x.txt; cd src", HOST_SHELL_FILE_COMMANDS],
    ["powershell", "New-Item -ItemType SymbolicLink -Path link -Value C:/x", HOST_SHELL_OTHER], ["powershell", "ni link -it:Junction -Target C:/x", HOST_SHELL_OTHER],
    ["powershell", "New-Item -ty SymbolicLink -Path link -Value C:/x", HOST_SHELL_OTHER],
    ["bash", "uniq src/{in,out}", HOST_SHELL_OTHER], ["bash", "find . -{print,delete}", HOST_SHELL_OTHER],
    ["bash", "git --no-optional-locks push", HOST_SHELL_OTHER],
    ["bash", "git -P --no-optional-locks diff --output=x", HOST_SHELL_OTHER],
    ["bash", "ls; ".repeat(70)+"rm -f changed", HOST_SHELL_UNVERIFIED_FILE],
    ["powershell", "Get-Item a; ".repeat(70)+"Remove-Item a", HOST_SHELL_UNVERIFIED_FILE],
    // A file command in a long list cannot claim complete target analysis.
    ["bash", "touch local; " + "echo ok; ".repeat(63) + "echo changed > out.txt", HOST_SHELL_UNVERIFIED_FILE],
    ["powershell", "New-Item -ItemType Directory out", HOST_SHELL_FILE_COMMANDS],
    ["powershell", "Remove-Item env:FOO", HOST_SHELL_OTHER], ["powershell", "Set-Content x.txt $(Get-Date)", HOST_SHELL_OTHER],
  ] as const) assert.equal(classifyHostShellCommand(tool, command), expected, command);
  // Plan mode's judgment is unchanged: a file command is still not read-only there.
  assert.equal(findNonReadOnlyShellSegment("bash", "mkdir build"), "mkdir build");
});
