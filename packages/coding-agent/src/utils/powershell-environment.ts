import { win32 } from "node:path";

const TELEMETRY = "POWERSHELL_TELEMETRY_OPTOUT";

// The hook may supply a frozen environment. Windows treats key spelling as
// case insensitive, but the hook's plain object does not.
export function powerShellToolEnv(shell: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (win32.basename(shell).toLowerCase() !== "pwsh.exe") return env;
	for (const key of Object.keys(env)) {
		if (key.length === TELEMETRY.length && key.toUpperCase() === TELEMETRY && env[key] !== undefined) return env;
	}
	return { ...env, [TELEMETRY]: "1" };
}

// Only a boolean preference crosses into MXC. Keep arbitrary host values out
// of the guest policy, even if supplied under a recognized variable name.
export function powerShellSandboxTelemetry(env: NodeJS.ProcessEnv): string | undefined {
	const value = env[TELEMETRY] ?? "1";
	switch (value.toLowerCase()) {
		case "1": case "yes": case "true": return TELEMETRY + "=1";
		case "0": case "no": case "false": return TELEMETRY + "=0";
		default: return undefined;
	}
}
