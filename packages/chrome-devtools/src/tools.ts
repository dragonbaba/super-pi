import { borrowResultInputs, defineTool } from "@super-pi/coding-agent";
import { Type } from "typebox";
import {
	formatPage,
	getPage,
	listPages,
	resolvePage,
	resolvePageForNavigation,
	textResult,
	withCdp,
} from "./cdp-client.ts";
import { renderScreenshotResult, renderTextResult, renderToolCall, withStatus } from "./render.ts";
import { state } from "./runtime.ts";
import { formatScreenshotText, saveScreenshot, throwIfAborted } from "./screenshot.ts";
import { CHROME_DEVTOOLS_TOOL_NAMES } from "./tool-names.ts";

const MAX_CDP_TEXT_BYTES = 50 * 1024;
const CDP_SCOPE = "Use for local HTML/localhost preview, DOM/JavaScript inspection, UI validation, or a requested CDP endpoint. These tools are discoverable through tool_search with browser_debug or their exact names; no manual enable command is required. A missing local endpoint may launch an isolated browser profile. Check list_pages and select the intended target; this profile may not share the user's login or Browser Harness connection. Do not switch here to bypass incomplete Browser Harness approval; wait for user direction for that workflow.";

function boundedJson(value: unknown) {
	let serialized: string;
	try { serialized = JSON.stringify(value, null, 2); }
	catch { serialized = "[unserializable CDP result]"; }
	const bytes = Buffer.from(serialized, "utf8");
	if (bytes.length <= MAX_CDP_TEXT_BYTES) return { text: serialized, bytes: bytes.length, truncated: false };
	let text = bytes.subarray(0, MAX_CDP_TEXT_BYTES - 96).toString("utf8");
	if (text.endsWith("�")) text = text.slice(0, -1);
	return { text: `${text}\n\n[CDP output truncated: ${bytes.length} bytes total]`, bytes: bytes.length, truncated: true };
}

export const listPagesTool = defineTool({
	name: CHROME_DEVTOOLS_TOOL_NAMES[0],
	label: "Chrome DevTools: List Pages",
	description: `List Chrome tabs/pages from a Chrome DevTools Protocol endpoint. ${CDP_SCOPE}`,
	parameters: Type.Object({}),
	renderCall: renderToolCall("list pages"),
	renderResult: borrowResultInputs(renderTextResult),
	async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
		return withStatus(ctx, "list pages", async () => {
			const pages = await listPages();
			const bounded = boundedJson(pages.map(formatPage));
			return textResult(bounded.text, { pageCount: pages.length, outputBytes: bounded.bytes, truncated: bounded.truncated });
		});
	},
});

export const selectPageTool = defineTool({
	name: CHROME_DEVTOOLS_TOOL_NAMES[1],
	label: "Chrome DevTools: Select Page",
	description: `Select the active Chrome page for later chrome_devtools_* tool calls. ${CDP_SCOPE}`,
	parameters: Type.Object({
		pageId: Type.String({ description: "Page id from chrome_devtools_list_pages." }),
	}),
	renderCall: renderToolCall("select page"),
	renderResult: borrowResultInputs(renderTextResult),
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		return withStatus(ctx, "select page", async () => {
			const page = await getPage(params.pageId);
			state.activePageId = page.id;
			return textResult(`Selected page ${page.id}: ${page.title}\n${page.url}`, {
				page: formatPage(page),
			});
		});
	},
});

export const navigateTool = defineTool({
	name: CHROME_DEVTOOLS_TOOL_NAMES[2],
	label: "Chrome DevTools: Navigate",
	description:
		`Navigate a Chrome page to a URL through Chrome DevTools Protocol, creating a page first if none is available. ${CDP_SCOPE}`,
	parameters: Type.Object({
		url: Type.String({ description: "URL to navigate to." }),
		pageId: Type.Optional(
			Type.String({ description: "Optional page id. Defaults to selected or first page." }),
		),
	}),
	renderCall: renderToolCall("navigate"),
	renderResult: borrowResultInputs(renderTextResult),
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		return withStatus(ctx, "navigate", async () => {
			const { created, page } = await resolvePageForNavigation(params.pageId);
			const result = await withCdp(page, async (client) => {
				await client.send("Page.enable");
				return client.send("Page.navigate", { url: params.url });
			});

			state.activePageId = page.id;
			const action = created ? "Created page and navigated" : "Navigated";
			return textResult(`${action} ${page.id} to ${params.url}`, {
				created,
				page: formatPage(page),
				result,
			});
		});
	},
});

export const evaluateTool = defineTool({
	name: CHROME_DEVTOOLS_TOOL_NAMES[3],
	label: "Chrome DevTools: Evaluate",
	description: `Evaluate JavaScript in a Chrome page through Chrome DevTools Protocol. ${CDP_SCOPE}`,
	parameters: Type.Object({
		expression: Type.String({ maxLength: 64 * 1024, description: "JavaScript expression to evaluate." }),
		pageId: Type.Optional(
			Type.String({ description: "Optional page id. Defaults to selected or first page." }),
		),
		awaitPromise: Type.Optional(
			Type.Boolean({ description: "Whether to await a returned Promise. Defaults to true." }),
		),
	}),
	renderCall: renderToolCall("evaluate"),
	renderResult: borrowResultInputs(renderTextResult),
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		return withStatus(ctx, "evaluate", async () => {
			const page = await resolvePage(params.pageId);
			const result = await withCdp(page, (client) =>
				client.send("Runtime.evaluate", {
					expression: params.expression,
					awaitPromise: params.awaitPromise ?? true,
					returnByValue: true,
				}),
			);

			state.activePageId = page.id;
			const bounded = boundedJson(result);
			return textResult(bounded.text, {
				page: formatPage(page),
				outputBytes: bounded.bytes,
				truncated: bounded.truncated,
			});
		});
	},
});

export const screenshotTool = defineTool({
	name: CHROME_DEVTOOLS_TOOL_NAMES[4],
	label: "Chrome DevTools: Screenshot",
	description: `Capture a PNG screenshot from a Chrome page through Chrome DevTools Protocol. ${CDP_SCOPE}`,
	parameters: Type.Object({
		pageId: Type.Optional(
			Type.String({ description: "Optional page id. Defaults to selected or first page." }),
		),
		fullPage: Type.Optional(
			Type.Boolean({ description: "Capture the full document, not just the viewport." }),
		),
		savePath: Type.Optional(
			Type.String({
				description:
					"Screenshot is always saved as a PNG file. Optional output path; omitted defaults to a unique temp file. Relative paths resolve from the current working directory. A leading @ is part of the filename. Existing regular files are replaced.",
			}),
		),
	}),
	renderCall: renderToolCall("screenshot"),
	renderResult: borrowResultInputs(renderScreenshotResult),
	async execute(_toolCallId, params, signal, _onUpdate, ctx) {
		return withStatus(ctx, "screenshot", async () => {
			const page = await resolvePage(params.pageId);
			const result = await withCdp(page, async (client) => {
				throwIfAborted(signal);
				await client.send("Page.enable");

				if (!params.fullPage) {
					return client.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
				}

				const metrics = await client.send<{
					contentSize: { x: number; y: number; width: number; height: number };
				}>("Page.getLayoutMetrics");

				throwIfAborted(signal);
				return client.send<{ data: string }>("Page.captureScreenshot", {
					captureBeyondViewport: true,
					format: "png",
					clip: {
						x: metrics.contentSize.x,
						y: metrics.contentSize.y,
						width: metrics.contentSize.width,
						height: metrics.contentSize.height,
						scale: 1,
					},
				});
			});

			state.activePageId = page.id;
			const savedScreenshot = await saveScreenshot(result.data, params.savePath, ctx.cwd, signal);
			return {
				content: [
					{
						type: "text",
						text: formatScreenshotText(page, savedScreenshot),
					},
					{ type: "image", data: result.data, mimeType: "image/png" },
				],
				details: {
					page: formatPage(page),
					bytes: savedScreenshot.bytes,
					savedPath: savedScreenshot.savedPath,
					isDefaultPath: savedScreenshot.isDefaultPath,
				},
			};
		});
	},
});
