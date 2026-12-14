import assert from "node:assert/strict";
import test from "node:test";
import { searchFixture } from "./helpers/tool-search-fixture.ts";

test("local media discovery supports Chinese and exact lookup without moving public searches", async () => {
	const f = searchFixture([{ name: "web_search", description: "search the web" },
		{ name: "read_media", description: "inspect local audio and video headers" }]);
	for (const query of ["录音", "音频", "read_media", "视频"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["read_media"], query);
	}
	f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("联网搜索视频")).details.added, ["web_search"]);
	const other = searchFixture([{ name: "video_edit", description: "edit video" }]);
	assert.deepEqual((await other.search("video edit")).details.added, ["video_edit"]);
});

test("media formats and filenames use token boundaries and preserve explicit scopes", async () => {
	const f = searchFixture([
		{ name: "read_media", description: "inspect local tracks" },
		{ name: "ast_search", description: "Use lsp_navigate for navigation. Read movement declarations." },
		{ name: "session_search", description: "search prior conversations" },
		{ name: "web_search", description: "search the web" },
	]);
	for (const ext of ["mp4", "mp3", "m4a", "mkv", "webm", "flac", "ogg", "mov", "avi", "aac", "opus", "wav"]) {
		for (const query of ["读取 " + ext, "session." + ext, "D:\\My Videos\\Battle clip." + ext.toUpperCase()]) {
			f.setActive(["tool_search"]);
			assert.deepEqual((await f.search(query)).details.added, ["read_media"], query);
		}
	}
	f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("联网搜索 combat.mp4")).details.added, ["web_search"]);
	assert.deepEqual((await f.search("读取avi")).details.added, ["read_media"]);
	f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("read_media")).details.added, ["read_media"]);
	assert.deepEqual((await f.search("avi", 6, true)).details.added, []);
	const specialized = searchFixture([{ name: "avi_export", description: "export frames" },
		{ name: "convert", description: "navigate and convert AVI" }, { name: "read_media", description: "inspect tracks" }]);
	assert.deepEqual((await specialized.search("convert clip.avi", 1)).details.added, ["convert"]);
	assert.deepEqual((await specialized.search("avi", 1)).details.added, ["avi_export"]);
});

test("Chinese search intent distinguishes memory and public web lookup", async () => {
	const f = searchFixture([
		{ name: "web_search", description: "搜索网页" }, { name: "browser_exec", description: "搜索网页" },
		{ name: "memory_search", description: "search memory" },
	]);
	assert.deepEqual((await f.search("搜索记忆")).details.added, ["memory_search"]);
	assert.deepEqual((await f.search("联网搜索")).details.added, ["web_search"]);
	assert.deepEqual((await f.search("搜索记忆", 6, true)).details.added, []);
});

test("Chinese lookups compose the verb, scope and subject without treating arbitrary history as memory", async () => {
	const f = searchFixture([
		{ name: "web_search", description: "搜索网页 查询 搜索历史" },
		{ name: "browser_exec", description: "检索 查询 搜索" },
		{ name: "memory_search", description: "memory" },
	]);
	for (const query of ["搜索历史记忆", "请帮我检索之前的对话记录", "查找最近的会话", "搜索 记忆：网页搜索", "聊天记录查询"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["memory_search"], query);
	}
	for (const query of ["联网搜索历史记忆", "请帮忙联网查询记忆方法", "查询网页上的记忆方法", "搜索网络资料"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["web_search"], query);
	}
	f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("搜索历史天气")).details.added, ["web_search"]);
	assert.deepEqual((await f.search("搜索历史记忆", 6, true)).details.added, []);
});

const lookupTools = [
	{ name: "web_search", description: "Search public web sources through SearXNG." },
	{ name: "browser_exec", description: "Interact with the user's browser." },
	{ name: "memory_search", description: "Search durable user, project, global, or failure memories by query and optional scope filters." },
	{ name: "session_search", description: "Search past Pi conversations directly in session JSONL files using a Markdown request." },
];

test("history alone never activates conversation search in an English catalog", async () => {
	const f = searchFixture(lookupTools);
	for (const query of ["搜索历史天气", "Pi 查询历史版本更新日志", "查询历史版本更新日志", "查询聊天机器人 API 文档",
		"搜索记忆方法", "检索会话管理文档", "搜索对话系统", "查询网络协议规范"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["web_search"], query);
	}
	f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("查找浏览器历史记录")).details.added, ["browser_exec"]);
	assert.deepEqual((await f.search("查找浏览器历史记录")).details.alreadyActive, ["browser_exec"]);
	assert.deepEqual((await f.search("历史")).details.added, []);
	f.setCatalog([{ name: "web_search", description: "Public search", available: false }, ...lookupTools.slice(1)]);
	assert.deepEqual((await f.search("搜索历史天气")).details.added, []);
});

test("scope detection keeps mixed prefixes and repeated words in their original order", async () => {
	const f = searchFixture(lookupTools);
	for (const query of ["Pi 查询对话记录", "Super Pi 搜索记忆", "AI 搜索历史记忆", "2026年查询会话记录",
		"查询聊天机器人聊天记录", "搜索关于聊天机器人的聊天记录"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["memory_search", "session_search"], query);
	}
	f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("Pi 查询网络协议相关的网络资料和聊天记录")).details.added, ["web_search"]);
	assert.deepEqual((await f.search("AI 搜索历史记忆", 6, true)).details.added, []);
});

const networkTools = [
	...lookupTools,
	{ name: "iot_docs", description: "IoT SDK 物联网设备与传感器开发指南" },
	{ name: "net_spec", description: "IETF 互联网协议标准与 RFC 索引" },
	{ name: "v2x", description: "V2X 车联网标准" },
];

test("network topics reach their dedicated tools without activating other network capabilities", async () => {
	const f = searchFixture(networkTools);
	for (const [query, name] of [
		["查询物联网设备开发文档", "iot_docs"], ["查询互联网协议规范", "net_spec"],
		["查询网络协议规范", "net_spec"], ["搜索物联网", "iot_docs"], ["Pi 查询工业互联网协议", "net_spec"],
		["查找车联网", "v2x"],
	]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, [name], query);
		assert.deepEqual((await f.search(query)).details.alreadyActive, [name], query);
	}
});

test("a network topic does not mask a later memory or online instruction", async () => {
	const f = searchFixture(networkTools);
	for (const query of ["搜索物联网的聊天记录", "互联网协议，请查询对话记录", "搜索聊天记录，联网确认物联网设备"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["memory_search", "session_search"], query);
	}
	for (const query of ["联网查询物联网设备开发文档", "物联网设备，请联网查询开发文档",
		"请帮忙联网查询互联网协议", "搜索互联网上的协议", "搜索互联网资料", "联网 查询物联网设备",
		"请联网帮我搜索物联网设备", "联网查询互联网协议的聊天记录",
		"请联网后查询物联网设备开发文档", "请联网实时查询互联网协议规范", "联网快速搜索物联网设备"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["web_search"], query);
	}
	assert.deepEqual((await searchFixture(lookupTools).search("查询物联网设备开发文档")).details.added, ["web_search"]);
});

const localDocs = [
	...networkTools,
	{ name: "sync_docs", description: "Distributed systems reference 同步架构与冲突解决" },
	{ name: "cache_docs", description: "Storage reference 本地缓存与淘汰策略" },
];

test("connectivity topics and negated lookups retain dedicated matches on repeat discovery", async () => {
	const f = searchFixture(localDocs);
	for (const [query, name] of [
		["查询多端联网同步架构文档", "sync_docs"], ["多端联网同步架构查询", "sync_docs"],
		["查询不联网时的本地缓存策略", "cache_docs"], ["请不要联网，查询缓存策略", "cache_docs"],
		["Pi 禁止 联网 搜索同步架构", "sync_docs"], ["查询本地缓存策略，请勿联网", "cache_docs"],
		["搜索 联网同步架构", "sync_docs"], ["查询需要联网的缓存策略", "cache_docs"],
		["不联网查找浏览器历史记录", "browser_exec"],
	]) {
		f.setActive(["tool_search"]);
		const first = await f.search(query);
		assert.deepEqual(first.details.added, [name], query);
		const again = await f.search(query);
		assert.deepEqual(again.details.added, [], query);
		assert.deepEqual(again.details.alreadyActive, [name], query);
	}
	// 设备 is also a real term in the IoT catalog entry. Keep that partial match.
	for (const query of ["设备同步架构查询", "设备联网同步架构查询"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["sync_docs", "iot_docs"], query);
	}
});

test("negating online lookup suppresses both forced and fallback web discovery for that query", async () => {
	for (const active of [["tool_search"], ["tool_search", "web_search"]]) {
		const f = searchFixture(networkTools);
		f.setActive(active);
		for (const query of ["查询不联网时的本地缓存策略", "不要联网查询版本", "查询网页资料，请勿联网",
			"无需联网，搜索网络资料", "请别联网查天气", "不允许联网搜索天气"]) {
			const result = await f.search(query);
			assert.deepEqual(result.details.added, [], query);
			assert.deepEqual(result.details.alreadyActive, [], query);
		}
		assert.equal(f.counters.activationCalls, 0);
		const next = await f.search("查询多端联网同步架构文档");
		assert.deepEqual([...next.details.added, ...next.details.alreadyActive], ["web_search"]);
	}
});

test("connectivity terms preserve memory scope and explicit requests for an online lookup", async () => {
	const f = searchFixture(localDocs);
	for (const query of ["查询多端联网同步的聊天记录", "不联网查询会话记录"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["memory_search", "session_search"], query);
	}
	for (const query of ["联网查询多端联网同步架构文档", "联网同步架构，请联网后再查询", "查询本地缓存策略，请联网",
		"请联网搜索不联网时的缓存策略", "请联网详细查询同步架构", "联网仔细检索同步架构",
		"联网并搜索缓存策略", "请先联网帮我详细查询同步架构"]) {
		f.setActive(["tool_search"]);
		assert.deepEqual((await f.search(query)).details.added, ["web_search"], query);
	}
});

test("an explicit online directive can follow a lookup or surround an offline subject", async () => {
	for (const catalog of [localDocs, lookupTools]) {
		const f = searchFixture(catalog);
		for (const query of ["查询同步架构，请联网后再查询", "查询缓存策略，请联网详细搜索",
			"查询缓存策略，联网仔细搜索", "请联网搜索不联网的缓存策略", "请联网查询无需联网的缓存策略",
			"请联网搜索不联网也能使用的缓存策略", "不联网时的缓存策略，请联网搜索",
			"查询不联网的缓存策略，并联网搜一下最新文档"]) {
			f.setActive(["tool_search"]);
			assert.deepEqual((await f.search(query)).details.added, ["web_search"], query);
		}
		for (const query of ["请联网搜索缓存策略，改为不要联网", "查询缓存策略，请勿联网检索",
			"请联网查询无需联网的缓存策略，请勿联网", "请勿联网，查询缓存策略"]) {
			f.setActive(["tool_search"]);
			assert.deepEqual((await f.search(query)).details.added, catalog === localDocs ? ["cache_docs"] : [], query);
		}
	}
});

test("a later web topic cannot turn an offline request into a web or browser lookup", async () => {
	for (const catalog of [localDocs, lookupTools, lookupTools.slice(1)]) {
		const selections = [["tool_search"]];
		if (catalog.some(tool => tool.name === "web_search")) selections.push(["tool_search", "web_search"]);
		for (const active of selections) {
			const f = searchFixture(catalog);
			f.setActive(active);
			for (const query of ["无需联网详细查询网页资料", "不用联网直接搜索网页资料",
				"不联网帮我搜索网络资料", "查询网络资料，请不用联网详细搜索"]) {
				const result = await f.search(query);
				assert.deepEqual(result.details.added, [], query);
				assert.deepEqual(result.details.alreadyActive, [], query);
			}
			assert.equal(f.counters.activationCalls, 0);
		}
	}
	for (const query of ["请联网搜索不联网的网页资料", "查询网页上的不联网方案",
		"查询不联网的网页资料，请联网后再查"]) {
		assert.deepEqual((await searchFixture(localDocs).search(query)).details.added, ["web_search"], query);
	}
});

test("a configured server and capability select MCP discovery without activating the whole namespace", async () => {
	const tools = [
		{ name: "mcp_search_tools", description: "directory" },
		{ name: "mcp__blender__execute_code", mcpServer: "Blender", description: "Execute Blender code" },
		{ name: "mcp__blender__render_viewport", mcpServer: "Blender", description: "Render viewport" },
	];
	const f = searchFixture(tools);
	const first = await f.search("blender 渲染");
	assert.deepEqual(first.details.added, ["mcp_search_tools"]);
	assert.match(first.content[0].text, /mcp_search_tools.*query/);
	assert.deepEqual((await f.search("Blender scene")).details.alreadyActive, ["mcp_search_tools"]);
	assert.deepEqual((await f.search("Blender 查询会话记录")).details.alreadyActive, ["mcp_search_tools"]);
	assert.deepEqual((await f.search("mcp__blender__render_viewport", 6, true)).details.added, ["mcp__blender__render_viewport"]);
});

test("a Chinese topic containing a scope noun still reaches matching capability descriptions", async () => {
	for (const query of ["查询聊天机器人 API 文档", "搜索记忆方法", "检索会话管理文档", "搜索对话系统", "查询网络协议规范"]) {
		const f = searchFixture([
			...lookupTools,
			{ name: "docs_lookup", description: "Reference docs for chatbots and AI. 聊天机器人、记忆方法、会话管理、对话系统与网络协议参考文档" },
		]);
		assert.deepEqual((await f.search(query)).details.added, ["docs_lookup"], query);
	}
});

for (const [query, description] of [["café", "cafe\u0301 menu"], ["cafe\u0301", "café menu"]]) test(`canonical Unicode equivalence: ${JSON.stringify(query)}`, async () => {
	const f = searchFixture([{ name: "z_menu", description }]);
	assert.deepEqual((await f.search(query)).details.added, ["z_menu"]);
});
for (const [query, description] of [["搜索数据库", "搜索 SQL 数据库中的记录"], ["検索ファイル", "ファイルを検索する"]]) test(`word boundaries without spaces: ${query}`, async () => {
	const f = searchFixture([{ name: "z_search", description }]);
	assert.deepEqual((await f.search(query)).details.added, ["z_search"]);
});
test("name matches break equal coverage ties; full coverage outranks a partial name", async () => {
	const f = searchFixture([
		{ name: "a_misc", description: "export a report" },
		{ name: "z_report_export", description: "produce output" },
		{ name: "a_report", description: "show results" },
	]);
	assert.deepEqual((await f.search("report export")).details.added, ["z_report_export", "a_misc", "a_report"]);
});
test("duplicate words cannot overweight partial coverage", async () => {
	const tools = [{ name: "a_export", description: "exports data" }, { name: "z_all", description: "export report archive" }];
	const f = searchFixture(tools);
	const first = await f.search("export report archive"); f.setActive(["tool_search"]);
	const second = await f.search("export export export report archive");
	assert.deepEqual(second.details.matches, first.details.matches);
	assert.equal(second.details.added[0], "z_all");
});
test("exact complete tool name dominates; ties remain deterministic", async () => {
	const f = searchFixture([{ name: "z_exact_name", description: "" }, { name: "a_other", description: "z exact name" }, { name: "b_other", description: "z exact name" }]);
	assert.deepEqual((await f.search("  Z_EXACT_NAME  ")).details.added, ["z_exact_name", "a_other", "b_other"]);
});
test("Unicode marks without a precomposed form stay part of the term", async () => {
	const f = searchFixture([{ name: "a_plain", description: "q tools" }, { name: "z_marked", description: "q\u0301 tools" }]);
	assert.deepEqual((await f.search("q\u0301")).details.added, ["z_marked"]);
});
test("catalog filters and activation rejection remain authoritative", async () => {
	const f = searchFixture([
		{ name: "hidden", description: "export", available: false }, { name: "active", description: "export" },
		{ name: "goal_complete", description: "export" }, { name: "plan_mode_question", description: "export" },
		{ name: "inspect_image", description: "export" }, { name: "allowed", description: "export" }, { name: "rejected", description: "export" },
	]);
	f.setActive(["tool_search", "active"]); f.setAllowed(name => name !== "rejected");
	const result = await f.search("export", 12);
	assert.deepEqual(result.details.matches.map((m: any) => m.name), ["allowed", "rejected"]);
	assert.deepEqual(result.details.added, ["allowed"]); assert.deepEqual(result.details.rejected, ["rejected"]);
	assert.deepEqual(f.counters, { catalogReads: 1, activationCalls: 1 });
});
test("browser routing and pending approval remain isolated", async () => {
	const f = searchFixture([{ name: "browser_exec", description: "web search" }, { name: "chrome_devtools_list_pages", description: "web search local preview" }]);
	assert.deepEqual((await f.search("web search")).details.added, ["browser_exec"]);
	f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("本地页面预览")).details.added, ["chrome_devtools_list_pages"]);
	f.setActive(["tool_search"]);
	f.emit("tool_execution_end", { toolName: "browser_exec", isError: true, result: { content: [{ type: "text", text: "[BROWSER_EXEC_PERMISSION_REQUIRED] fixture" }] } });
	const before = f.counters.activationCalls;
	assert.equal((await f.search("browser_debug")).details.blocked, "browser_approval");
	assert.equal(f.counters.activationCalls, before);
});
test("each explicit search observes current catalog and an empty query cannot activate tools", async () => {
	const f = searchFixture([{ name: "one", description: "lookup" }]);
	assert.deepEqual((await f.search("lookup")).details.added, ["one"]);
	f.setCatalog([{ name: "two", description: "lookup" }]); f.setActive(["tool_search"]);
	assert.deepEqual((await f.search("lookup")).details.added, ["two"]);
	const before = f.counters.activationCalls;
	assert.deepEqual((await f.search(" --- ")).details.added, []); assert.equal(f.counters.activationCalls, before);
});
