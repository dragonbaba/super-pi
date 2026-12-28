/** Shared by the lightweight worker, host and ordinary agent defaults. Explicit selections still apply. */
export const INVESTIGATION_TOOLS = Object.freeze(["read", "grep", "find", "ls", "ast_search"] as const);

export const GIT_BASH_PIPE_GUIDANCE = "For logs prefer native grep with glob and limit when available. Git Bash loops piped to head can hang. For finite output use sed -n '1,20p' without q to drain the pipe.";

/** Built once per prompt from the visible catalog. Explicit selections may expose only a subset. */
export function workspaceToolGuidance(tools: readonly string[], nested?: readonly string[]): string {
	const choices: string[] = [];
	if (tools.includes("read") || nested?.includes("read")) choices.push("read for known paths");
	if (tools.includes("find") || nested?.includes("find")) choices.push("find for file names, especially in large directories (includeIgnored:true for generated files when supported)");
	if (tools.includes("grep") || nested?.includes("grep")) choices.push("grep for file contents");
	if (tools.includes("ast_search") || nested?.includes("ast_search")) choices.push("ast_search for syntax patterns");
	if (tools.includes("ls") || nested?.includes("ls")) choices.push("ls for a shallow directory overview (a truncated listing cannot establish absence)");
	if (tools.includes("edit") || nested?.includes("edit")) choices.push("edit for precise changes");
	if (tools.includes("file_batch") || nested?.includes("file_batch")) choices.push("file_batch for grouped file operations");
	if (!choices.length) return "";
	let text = "Prefer native workspace tools when applicable. Use " + choices.join(", ") + ".";
	if (tools.includes("codemode")) text += " Combine independent queries and filter results in CodeMode.";
	if (tools.includes("bash") || nested?.includes("bash") || tools.includes("powershell") || nested?.includes("powershell"))
		text += " Use a shell for builds, tests, external programs or missing capabilities. Avoid long directory listings piped through filters for name searches.";
	return text;
}
