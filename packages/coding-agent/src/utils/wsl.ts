import { readFileSync } from "node:fs";
import { release } from "node:os";

const WSL_KERNEL_PATTERN = /microsoft|wsl/i;
let kernelIsWSL: boolean | undefined;

export function isWSL(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return true;
	if (process.platform !== "linux") return false;
	if (kernelIsWSL === undefined) {
		try {
			kernelIsWSL = WSL_KERNEL_PATTERN.test(readFileSync("/proc/version", "utf8"));
		} catch {
			kernelIsWSL = WSL_KERNEL_PATTERN.test(release());
		}
	}
	return kernelIsWSL;
}
