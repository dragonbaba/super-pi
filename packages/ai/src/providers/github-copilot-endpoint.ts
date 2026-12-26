import type { OAuthCredential } from "../auth/types.ts";

export const COPILOT_DEFAULT_URL = "https://api.individual.githubcopilot.com";
const COPILOT_API_ORIGIN = /^https:\/\/api(?:\.[a-z0-9-]+)*\.githubcopilot\.com$/i;
const PROXY_ENDPOINT = /proxy-ep=([^;]+)/;
const PROXY_PREFIX = /^proxy\./;

export function normalizeCopilotDomain(input: string): string | null {
	const trimmed = input.trim();
	if (!trimmed) return null;
	try {
		const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
		return url.hostname;
	} catch {
		return null;
	}
}

export function copilotEnterpriseDomain(credential: OAuthCredential): string | undefined {
	const enterpriseUrl = credential.enterpriseUrl;
	if (typeof enterpriseUrl !== "string" || !enterpriseUrl) return undefined;
	return normalizeCopilotDomain(enterpriseUrl) ?? undefined;
}

export function getGitHubCopilotBaseUrl(token?: string, enterpriseDomain?: string): string {
	const proxy = token?.match(PROXY_ENDPOINT)?.[1];
	if (proxy) return `https://${proxy.replace(PROXY_PREFIX, "api.")}`;
	return enterpriseDomain ? `https://copilot-api.${enterpriseDomain}` : COPILOT_DEFAULT_URL;
}

export function isCopilotAccountEndpoint(url: string, credential: OAuthCredential): boolean {
	const domain = copilotEnterpriseDomain(credential);
	return url === getGitHubCopilotBaseUrl(credential.access, domain) &&
		(COPILOT_API_ORIGIN.test(url) || url === getGitHubCopilotBaseUrl(undefined, domain));
}
