import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { getShellConfig } from "../../utils/shell.ts";
import { isPathWithin } from "../../utils/paths.ts";
import type { NativeShellMutations } from "./native-mutations.ts";

const run = promisify(execFile);
const lineBreak = /\r?\n/;
const drivePath = /^[A-Za-z]:[\\/]/;

/** Translate all observed literal operands in one argv-only call using the selected Git installation's mounts. */
export async function resolveGitBashTempTargets(shell: NativeShellMutations, configuredShell: string | undefined, cwd: string, directories: readonly string[], signal?: AbortSignal): Promise<string | undefined> {
  const operands: string[] = [];
  for (const item of shell.targets) if (item.gitBashPath !== undefined) operands.push(item.gitBashPath);
  if (!operands.length) return;
  try {
    const bash = await realpath(getShellConfig().shell);
    if ((configuredShell && relative(bash, await realpath(configuredShell)) !== "") || basename(bash).toLowerCase() !== "bash.exe")
      throw new Error("Different shell installation");
    const bin = dirname(bash);
    const parent = dirname(bin);
    const root = basename(parent).toLowerCase() === "usr" ? dirname(parent) : parent;
    if (basename(bin).toLowerCase() !== "bin" || !(await stat(join(root, "cmd", "git.exe"))).isFile()) throw new Error("Not Git for Windows");
    // The converter runs during authorization. A project must not supply this executable or its libraries.
    for (const workspace of [await realpath(cwd), ...directories]) {
      if (isPathWithin(root, workspace) || isPathWithin(workspace, root)) throw new Error("Project-local Git installation");
    }
    const expected = join(root, "usr", "bin", "cygpath.exe");
    const converter = await realpath(expected);
    if (relative(expected, converter) !== "") throw new Error("Redirected Git converter");
    const { stdout } = await run(converter, ["-aw", "-C", "UTF8", "--", "/tmp", ...operands], { cwd: dirname(converter), windowsHide: true, timeout: 5000, signal });
    const paths = stdout.split(lineBreak);
    if (paths.at(-1) === "") paths.pop();
    if (paths.length !== operands.length + 1 || paths.some(path => !drivePath.test(path) && !path.startsWith("\\\\")))
      throw new Error("Incomplete native path translation");
    const tempRoot = await realpath(paths[0]!);
    let index = 1;
    for (const item of shell.targets) if (item.gitBashPath !== undefined) item.target = paths[index++]!;
    return tempRoot;
  } catch {
    signal?.throwIfAborted();
    // Keep independent known operands, and retain the existing uncertain-target decision.
    shell.targets = shell.targets.filter(item => item.gitBashPath === undefined);
    shell.uncertain = true;
  }
}
