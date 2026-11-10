/**
 * Blinking cursor: hides the editor's static inverse-video cursor and shows
 * the terminal's own cursor as a blinking block instead.
 * Requires "showHardwareCursor": true in settings.json.
 */

import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CURSOR_MARKER = "\x1b_pi:c\x07";
// DECSCUSR: 1 = blinking block, 3 = blinking underline, 5 = blinking bar, 0 = terminal default
const CURSOR_STYLE = "\x1b[1 q";
const CURSOR_RESET = "\x1b[0 q";
const FAKE_CURSOR = /(\x1b_pi:c\x07)\x1b\[7m(.*?)\x1b\[0m/;

class BlinkingCursorEditor extends CustomEditor {
	render(width: number): string[] {
		return super.render(width).map((line) => (line.includes(CURSOR_MARKER) ? line.replace(FAKE_CURSOR, "$1$2") : line));
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		process.stdout.write(CURSOR_STYLE);
		ctx.ui.setEditorComponent((tui, theme, kb) => new BlinkingCursorEditor(tui, theme, kb));
	});
	pi.on("session_shutdown", () => {
		process.stdout.write(CURSOR_RESET);
	});
}
