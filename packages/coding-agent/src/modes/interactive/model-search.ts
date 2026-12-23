export interface ModelSearchItem {
	id: string;
	provider: string;
	name?: string;
}

export function getModelSearchText(item: ModelSearchItem): string {
	const { id, provider } = item;
	const name = item.name ? ` ${item.name}` : "";
	return `${id} ${provider} ${provider}/${id} ${provider} ${id}${name}`;
}

/**
 * The /model selector search should rank exact provider-prefixed queries before proxy-provider IDs
 * like openrouter/openai/gpt-5. Only compact version queries need the bare ID first.
 */
export function getModelSelectorSearchText(item: ModelSearchItem, idFirst = false): string {
	const { id, provider } = item;
	const name = item.name ? ` ${item.name}` : "";
	return idFirst
		? `${id} ${provider} ${provider}/${id} ${provider}${name}`
		: `${provider} ${provider}/${id} ${provider} ${id}${name}`;
}
