import type { ExtensionAPI } from "@super-pi/coding-agent";
import promptUrlWidget from "./session-ui/prompt-url-widget.ts";
import tps from "./session-ui/tps.ts";

/** One bundled entry. Each feature still owns its state and can load independently. */
export default function sessionUi(pi: ExtensionAPI): void {
	promptUrlWidget(pi);
	tps(pi);
}
