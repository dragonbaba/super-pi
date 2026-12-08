/** Git for Windows' bash.exe launcher reconstructs and can truncate argv.
 * Keep the script out of that command line while leaving stdin available. */
export const SHELL_COMMAND_ENV_VAR = "SP_BASH_COMMAND";
const ENV_COMMAND_ARGS = ["-c", ': "${SP_BASH_COMMAND?Missing Bash command}"; eval -- "unset SP_BASH_COMMAND; $SP_BASH_COMMAND"'] as const;
const BASH_FILENAME = /(?:^|[\\/])bash(?:\.exe)?$/i;
const WSL_LAUNCHER = /(?:^|[\\/])(?:windowsapps[\\/]|windows[\\/](?:system32|sysnative)[\\/]bash\.exe$)/i;

interface ShellCommandConfig {
	shell: string;
	args: readonly string[];
	commandTransport?: "argv" | "stdin";
}

export function prepareShellInvocation(config: ShellCommandConfig, command: string, env: NodeJS.ProcessEnv) {
	if (config.commandTransport === "stdin") return { args: config.args, env, commandFromStdin: true };
	if (process.platform !== "win32" || config.commandTransport === "argv" || config.args.length !== 1 ||
		config.args[0] !== "-c" || !BASH_FILENAME.test(config.shell) || WSL_LAUNCHER.test(config.shell)) {
		return { args: [...config.args, command], env, commandFromStdin: false };
	}

	const childEnv: NodeJS.ProcessEnv = Object.create(null);
	// Copy only own entries and set the carrier once. Node passes only the
	// first case-insensitive match to CreateProcess.
	const keys = Object.keys(env);
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!;
		if (key.length !== SHELL_COMMAND_ENV_VAR.length || key.toUpperCase() !== SHELL_COMMAND_ENV_VAR) childEnv[key] = env[key];
	}
	childEnv[SHELL_COMMAND_ENV_VAR] = command;
	return { args: ENV_COMMAND_ARGS, env: childEnv, commandFromStdin: false };
}
