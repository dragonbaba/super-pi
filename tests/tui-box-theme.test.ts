import assert from "node:assert/strict";
import test from "node:test";
import { Text } from "@super-pi/tui";
import { offThemeChange, setTheme, theme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { alphaSession } from "./helpers/alpha-session.ts";

test("a covered editor and mounted selector both follow previews, including fallback to dark", async () => {
	const f = await alphaSession();
	try {
		await f.mode.init();
		await f.internal.loadInitializationHighlightLanguages();
		const editor = f.internal.editor;
		let hidden = 0;
		const invalidate = editor.invalidate.bind(editor);
		editor.invalidate = () => { hidden++; invalidate(); };
		let done!: () => void;
		const selector = new Text("choice", 0, 0, text => theme.bg("toolPendingBg", text));
		f.internal.showSelector((dismiss: () => void) => {
			done = dismiss;
			return { component: selector, focus: selector };
		});
		const dark = selector.render(12);
		assert.ok(setTheme("light").success);
		const light = selector.render(12);
		assert.notDeepEqual(light, dark);
		assert.ok(hidden > 0);
		hidden = 0;
		f.internal.themeController.preview("missing-sp110-23-theme");
		assert.deepEqual(selector.render(12), dark);
		assert.ok(hidden > 0);
		const controller = f.internal.themeController;
		offThemeChange(f.internal.handleThemeChange);
		hidden = 0;
		controller.setThemeName("light");
		assert.ok(hidden > 0);
		controller.settingsManager = { getThemeSetting: () => "light/missing-sp110-23-theme" };
		controller.autoSyncEnabled = true;
		let frames = 0;
		const request = controller.ui.requestRender.bind(controller.ui);
		controller.ui.requestRender = () => { frames++; request(); };
		controller.applyTerminalTheme("dark");
		assert.ok(frames > 0);
		assert.deepEqual(selector.render(12), dark);
		done();
		assert.equal(f.internal.editorContainer.children[0], editor);
	} finally {
		await f.release();
	}
});
