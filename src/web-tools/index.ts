/**
 * Web tools inline extension: registers the vendored `fetch` and `search`
 * tools with the agent session. Used as an InlineExtension factory by the
 * worker's resource loader.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fetchTool } from "./fetch.ts";
import { searchTool } from "./search.ts";

export function webToolsExtension(pi: ExtensionAPI) {
	pi.registerTool(fetchTool);
	pi.registerTool(searchTool);
}
