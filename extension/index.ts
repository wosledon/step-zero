/**
 * `/browser <url>` — opens a URL in StepCode Desktop's built-in browser panel.
 *
 * The desktop web host cannot reach the client's browser panel directly, so the
 * command emits a transient `notice` carrying a marker. The patched client
 * intercepts that marker and calls its internal `qA(url)` action.
 *
 * Set `STEPCODE_UI_MOD=open-browser` (done by launch-stepcode.cmd) to enable the
 * marker. Without it the command warns instead of leaking the marker into the UI.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@step-harness/coding-agent";

const MARKER = "__stepcode_open_browser__:";
const UI_MOD = "open-browser";

interface NotifyOptions {
	transient?: boolean;
	markdown?: boolean;
}

type NotifyWithOptions = (
	message: string,
	level: "info" | "warning" | "error",
	options?: NotifyOptions,
) => void;

function notify(
	ctx: ExtensionCommandContext,
	message: string,
	level: "info" | "warning" | "error" = "info",
	options?: NotifyOptions,
): void {
	(ctx.ui.notify as NotifyWithOptions)(message, level, options);
}

function normalizeUrl(input: string): string | null {
	const raw = input.trim();
	if (!raw) return null;
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return url.href;
	} catch {
		return null;
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("browser", {
		description: "在桌面内置浏览器中打开网址 (/browser <http(s)://...>)",
		handler: async (args, ctx) => {
			const url = normalizeUrl(args);
			if (!url) {
				notify(ctx, "用法：/browser <http:// 或 https:// 开头的网址>", "warning");
				return;
			}

			if (ctx.mode !== "rpc") {
				notify(ctx, "内置浏览器仅支持 StepCode 桌面端（Web 客户端）。", "warning");
				return;
			}

			if (process.env.STEPCODE_UI_MOD !== UI_MOD) {
				notify(
					ctx,
					"内置浏览器桥接未启用：请用 ~/.stepcode/ui-mod/launch-stepcode.cmd 启动 StepCode。",
					"warning",
				);
				return;
			}

			notify(ctx, `${MARKER}${url}`, "info", { transient: true });
		},
	});
}
