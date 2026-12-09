/** Only the first-party DeepSeek Flash endpoint serves these IDs as the same model. */
export function deepSeekFlashAliasTarget(id: string): "deepseek-flash" | undefined {
	return id === "deepseek-v4-flash" || id === "deepseek-v4-flash-vision-exp" ? "deepseek-flash" : undefined;
}
