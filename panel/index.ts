/**
 * `/panel` — starts a local web control panel for the current Step Code CLI
 * session and opens it in StepCode Desktop's built-in browser panel.
 *
 * The page talks to this extension over local HTTP + SSE:
 *   GET  /api/state  -> session history and running status
 *   GET  /api/events -> live message/tool/status events
 *   POST /api/send   -> pi.sendUserMessage() into the current session
 *   POST /api/abort  -> ctx.abort()
 *
 * Opening uses the same transient notice marker as `/browser`, so it requires
 * StepCode to be started through ~/.stepcode/ui-mod/launch-stepcode.cmd.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@step-harness/coding-agent";
import { createBoard } from "./board.mjs";
import { createSessionStore } from "./sessions.mjs";

const MARKER = "__stepcode_open_browser__:";
const UI_MOD = "open-browser";
const extensionDir = dirname(fileURLToPath(import.meta.url));
const htmlPath = join(extensionDir, "panel.html");

interface NotifyOptions {
	transient?: boolean;
	markdown?: boolean;
}

type NotifyWithOptions = (
	message: string,
	level: "info" | "warning" | "error",
	options?: NotifyOptions,
) => void;

interface PanelState {
	server: Server;
	port: number;
	url: string;
	token: string;
	clients: Set<ServerResponse>;
	heartbeat: NodeJS.Timeout;
}

let api: ExtensionAPI | null = null;
let latestCtx: any = null;
let running = false;
let panel: PanelState | null = null;
let board: any = null;
let sessions: any = null;

function notify(
	ctx: ExtensionCommandContext | any,
	message: string,
	level: "info" | "warning" | "error" = "info",
	options?: NotifyOptions,
): void {
	try {
		(ctx.ui.notify as NotifyWithOptions)(message, level, options);
	} catch {
		// notifications must never break the panel
	}
}

function captureContext(ctx: any): void {
	if (ctx) latestCtx = ctx;
}

function isIdleSafe(ctx: any): boolean {
	try {
		if (ctx && typeof ctx.isIdle === "function") return Boolean(ctx.isIdle());
	} catch {
		// stale context after session replacement
	}
	return true;
}

function isRunning(): boolean {
	if (running) return true;
	if (!latestCtx) return false;
	return !isIdleSafe(latestCtx);
}

function sessionName(): string | null {
	try {
		return (api as any)?.getSessionName?.() ?? null;
	} catch {
		return null;
	}
}

function broadcast(event: Record<string, unknown>): void {
	if (!panel) return;
	const payload = `data: ${JSON.stringify(event)}\n\n`;
	for (const client of [...panel.clients]) {
		try {
			client.write(payload);
		} catch {
			panel.clients.delete(client);
			client.destroy();
		}
	}
}

function broadcastStatus(): void {
	broadcast({
		type: "status",
		running: isRunning(),
		idle: isIdleSafe(latestCtx),
		sessionName: sessionName(),
	});
}

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n… (${text.length - limit} more chars)`;
}

function sanitizeContent(content: unknown, role: string): unknown[] {
	if (typeof content === "string") {
		return [{ type: "text", text: truncate(content, 200000) }];
	}
	if (!Array.isArray(content)) return [];
	const blocks: unknown[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const value = block as any;
		if (value.type === "text" && typeof value.text === "string") {
			const limit = role === "toolResult" ? 20000 : 200000;
			blocks.push({ type: "text", text: truncate(value.text, limit) });
		} else if (value.type === "thinking" && typeof value.thinking === "string") {
			blocks.push({ type: "thinking", thinking: truncate(value.thinking, 200000) });
		} else if (value.type === "toolCall") {
			blocks.push({
				type: "toolCall",
				id: value.id ?? null,
				name: value.name ?? "tool",
				arguments: value.arguments ?? null,
			});
		} else if (value.type === "image") {
			blocks.push({ type: "image", mimeType: value.mimeType ?? null });
		}
	}
	return blocks;
}

function sanitizeMessage(message: any): Record<string, unknown> | null {
	if (!message || typeof message !== "object") return null;
	const role = typeof message.role === "string" ? message.role : "unknown";
	const out: Record<string, unknown> = {
		role,
		content: sanitizeContent(message.content, role),
		timestamp: typeof message.timestamp === "number" ? message.timestamp : null,
	};
	if (role === "assistant") {
		out.provider = message.provider ?? null;
		out.model = message.model ?? null;
		out.stopReason = message.stopReason ?? null;
		if (message.errorMessage) out.errorMessage = String(message.errorMessage);
	}
	if (role === "toolResult") {
		out.toolCallId = message.toolCallId ?? null;
		out.toolName = message.toolName ?? null;
		out.isError = Boolean(message.isError);
	}
	return out;
}

function readHistory(ctx: any): Record<string, unknown>[] {
	try {
		const branch = ctx?.sessionManager?.getBranch?.() ?? [];
		const messages: Record<string, unknown>[] = [];
		for (const entry of branch) {
			if (!entry || entry.type !== "message") continue;
			const message = sanitizeMessage(entry.message);
			if (!message) continue;
			if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
				messages.push(message);
			}
		}
		return messages;
	} catch {
		return [];
	}
}

function previewValue(value: unknown, limit: number): string {
	try {
		const text = typeof value === "string" ? value : JSON.stringify(value);
		return truncate(text ?? "", limit);
	} catch {
		return "";
	}
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"Content-Length": Buffer.byteLength(body),
	});
	res.end(body);
}

function readBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
	const raw = await readBody(req);
	try {
		return JSON.parse(raw);
	} catch {
		throw new Error("invalid JSON");
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function handleSend(req: IncomingMessage, res: ServerResponse): Promise<void> {
	let body: any;
	try {
		body = JSON.parse(await readBody(req));
	} catch (error) {
		writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "invalid JSON" });
		return;
	}
	const text = typeof body?.text === "string" ? body.text : "";
	if (!text.trim()) {
		writeJson(res, 400, { ok: false, error: "text is required" });
		return;
	}
	const ctx = latestCtx;
	if (!ctx) {
		writeJson(res, 503, { ok: false, error: "no active session context yet" });
		return;
	}
	const idle = isIdleSafe(ctx);
	const mode = body?.mode === "followUp" ? "followUp" : "steer";
	const options: Record<string, unknown> = {
		source: "rpc",
		expandPromptTemplates: true,
	};
	if (!idle) options.deliverAs = mode;
	try {
		const result = (api as any)?.sendUserMessage?.(text, options);
		if (result && typeof result.catch === "function") {
			result.catch((error: unknown) => {
				broadcast({ type: "error", message: error instanceof Error ? error.message : String(error) });
			});
		}
		writeJson(res, 200, { ok: true, idle, deliverAs: idle ? null : mode });
	} catch (error) {
		writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
	}
}

function handleAbort(res: ServerResponse): void {
	const ctx = latestCtx;
	if (!ctx) {
		writeJson(res, 503, { ok: false, error: "no active session context yet" });
		return;
	}
	try {
		const result = ctx.abort?.();
		if (result && typeof result.catch === "function") result.catch(() => {});
		writeJson(res, 200, { ok: true });
	} catch (error) {
		writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
	}
}

function handleSse(req: IncomingMessage, res: ServerResponse): void {
	if (!panel) {
		res.writeHead(503);
		res.end("panel stopped");
		return;
	}
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	res.write("retry: 1000\n\n");
	panel.clients.add(res);
	req.on("close", () => panel?.clients.delete(res));
	res.write(
		`data: ${JSON.stringify({
			type: "status",
			running: isRunning(),
			idle: isIdleSafe(latestCtx),
			sessionName: sessionName(),
		})}\n\n`,
	);
	if (board) {
		res.write(`data: ${JSON.stringify({ type: "board", board: board.getState() })}\n\n`);
	}
}

function statePayload(): Record<string, unknown> {
	const ctx = latestCtx;
	return {
		sessionName: sessionName(),
		cwd: ctx?.cwd ?? null,
		running: isRunning(),
		idle: isIdleSafe(ctx),
		messages: ctx ? readHistory(ctx) : [],
	};
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, html: string): Promise<void> {
	if (!panel) {
		res.writeHead(503);
		res.end("panel stopped");
		return;
	}
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	if (url.searchParams.get("token") !== panel.token) {
		res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
		res.end("Forbidden");
		return;
	}

	if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
		});
		res.end(html);
		return;
	}
	if (req.method === "GET" && url.pathname === "/api/state") {
		writeJson(res, 200, statePayload());
		return;
	}
	if (req.method === "GET" && url.pathname === "/api/events") {
		handleSse(req, res);
		return;
	}
	if (req.method === "POST" && url.pathname === "/api/send") {
		await handleSend(req, res);
		return;
	}
	if (req.method === "POST" && url.pathname === "/api/abort") {
		handleAbort(res);
		return;
	}
	if (req.method === "GET" && url.pathname === "/api/board") {
		writeJson(
			res,
			200,
			board ? board.getState() : { settings: { maxConcurrent: 1, autoDispatch: false }, tasks: [], activeIds: [] },
		);
		return;
	}
	if (req.method === "POST" && url.pathname === "/api/tasks") {
		if (!board) {
			writeJson(res, 503, { ok: false, error: "board is not ready" });
			return;
		}
		try {
			const body = await readJsonBody(req);
			const task = board.createTask(body);
			writeJson(res, 200, { ok: true, task });
		} catch (error) {
			writeJson(res, 400, { ok: false, error: errorMessage(error) });
		}
		return;
	}
	if (req.method === "POST" && url.pathname === "/api/board/settings") {
		if (!board) {
			writeJson(res, 503, { ok: false, error: "board is not ready" });
			return;
		}
		try {
			const body = await readJsonBody(req);
			const settings = board.updateSettings(body);
			writeJson(res, 200, { ok: true, settings });
		} catch (error) {
			writeJson(res, 400, { ok: false, error: errorMessage(error) });
		}
		return;
	}
	const startMatch = /^\/api\/tasks\/([^/]+)\/start$/.exec(url.pathname);
	if (startMatch && req.method === "POST") {
		if (!board) {
			writeJson(res, 503, { ok: false, error: "board is not ready" });
			return;
		}
		try {
			const task = board.startTaskById(decodeURIComponent(startMatch[1]));
			writeJson(res, 200, { ok: true, task });
		} catch (error) {
			writeJson(res, 400, { ok: false, error: errorMessage(error) });
		}
		return;
	}
	const cancelMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(url.pathname);
	if (cancelMatch && req.method === "POST") {
		if (!board) {
			writeJson(res, 503, { ok: false, error: "board is not ready" });
			return;
		}
		try {
			const result = board.cancelTask(decodeURIComponent(cancelMatch[1]));
			writeJson(res, 200, result);
		} catch (error) {
			writeJson(res, 400, { ok: false, error: errorMessage(error) });
		}
		return;
	}
	if (req.method === "GET" && url.pathname === "/api/sessions") {
		writeJson(res, 200, { ok: true, sessions: sessions ? sessions.list() : [] });
		return;
	}
	const sessionImportMatch = /^\/api\/sessions\/([^/]+)\/import$/.exec(url.pathname);
	if (sessionImportMatch && req.method === "POST") {
		if (!board) {
			writeJson(res, 503, { ok: false, error: "board is not ready" });
			return;
		}
		try {
			const sessionId = decodeURIComponent(sessionImportMatch[1]);
			const body = await readJsonBody(req);
			const detail = sessions?.get(sessionId);
			const summary = detail ?? sessions?.findSummary(sessionId);
			if (!summary) {
				writeJson(res, 404, { ok: false, error: "会话不存在" });
				return;
			}
			const resume = Boolean(body?.resume);
			const prompt =
				(typeof body?.prompt === "string" && body.prompt.trim()) ||
				(resume ? "继续上次的任务" : summary.lastUserPrompt || `继续会话：${summary.title}`);
			const task = board.createTask({
				title:
					typeof body?.title === "string" && body.title.trim() ? body.title : summary.title,
				prompt,
				cwd:
					typeof body?.cwd === "string" && body.cwd.trim() ? body.cwd : summary.cwd || undefined,
				status: typeof body?.status === "string" ? body.status : resume ? "todo" : "planning",
				sourceSessionId: summary.id,
				...(resume ? { resumeSessionId: summary.id } : {}),
			});
			writeJson(res, 200, { ok: true, task });
		} catch (error) {
			writeJson(res, 400, { ok: false, error: errorMessage(error) });
		}
		return;
	}
	const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
	if (sessionMatch && req.method === "GET") {
		const sessionId = decodeURIComponent(sessionMatch[1]);
		const detail = sessions?.get(sessionId);
		if (!detail) {
			writeJson(res, 404, { ok: false, error: "会话不存在" });
			return;
		}
		writeJson(res, 200, { ok: true, session: detail });
		return;
	}
	const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname);	if (taskMatch) {
		if (!board) {
			writeJson(res, 503, { ok: false, error: "board is not ready" });
			return;
		}
		const id = decodeURIComponent(taskMatch[1]);
		if (req.method === "PATCH") {
			try {
				const body = await readJsonBody(req);
				const task = board.updateTask(id, body);
				writeJson(res, 200, { ok: true, task });
			} catch (error) {
				writeJson(res, 400, { ok: false, error: errorMessage(error) });
			}
			return;
		}
		if (req.method === "DELETE") {
			try {
				const result = board.deleteTask(id);
				writeJson(res, 200, result);
			} catch (error) {
				writeJson(res, 400, { ok: false, error: errorMessage(error) });
			}
			return;
		}
	}
	res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
	res.end("Not found");
}

async function startPanel(port: number): Promise<PanelState> {
	const html = readFileSync(htmlPath, "utf8");
	const token = randomBytes(16).toString("hex");
	const server = createServer((req, res) => {
		void handleRequest(req, res, html).catch((error) => {
			if (!res.headersSent) {
				writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
			} else {
				res.end();
			}
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("panel server did not report a port");
	}
	const actualPort = address.port;
	const state: PanelState = {
		server,
		port: actualPort,
		url: `http://127.0.0.1:${actualPort}/?token=${token}`,
		token,
		clients: new Set(),
		heartbeat: setInterval(() => {
			for (const client of [...state.clients]) {
				try {
					client.write(": ping\n\n");
				} catch {
					state.clients.delete(client);
				}
			}
		}, 15000),
	};
	state.heartbeat.unref?.();
	panel = state;
	return state;
}

function stopPanel(): void {
	if (!panel) return;
	const current = panel;
	panel = null;
	clearInterval(current.heartbeat);
	for (const client of [...current.clients]) {
		try {
			client.end();
		} catch {
			// ignore
		}
	}
	current.clients.clear();
	try {
		current.server.closeAllConnections?.();
		current.server.close();
	} catch {
		// ignore
	}
}

function openInBuiltInBrowser(ctx: any, url: string): boolean {
	if (process.env.STEPCODE_UI_MOD !== UI_MOD || ctx?.mode !== "rpc") return false;
	notify(ctx, `${MARKER}${url}`, "info", { transient: true });
	return true;
}

function parseArgs(input: string): { subcommand: string; flags: Record<string, string | true> } {
	const tokens = input.split(/\s+/).filter((token) => token.length > 0);
	const parsed: { subcommand: string; flags: Record<string, string | true> } = {
		subcommand: "",
		flags: {},
	};
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (!token.startsWith("--")) {
			if (!parsed.subcommand) parsed.subcommand = token;
			continue;
		}
		const name = token.slice(2);
		const next = tokens[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			parsed.flags[name] = next;
			i += 1;
		} else {
			parsed.flags[name] = true;
		}
	}
	return parsed;
}

export default function (pi: ExtensionAPI) {
	api = pi;
	board = createBoard({
		broadcast: (event: Record<string, unknown>) => broadcast(event),
		getDefaultCwd: () => latestCtx?.cwd ?? process.cwd(),
		log: (line: string) => {
			try {
				process.stderr.write(`${line}\n`);
			} catch {
				// ignore logging failures
			}
		},
	});
	sessions = createSessionStore({
		log: (line: string) => {
			try {
				process.stderr.write(`${line}\n`);
			} catch {
				// ignore logging failures
			}
		},
	});

	pi.registerCommand("panel", {
		description:
			"在桌面内置浏览器中打开当前 CLI 会话任务看板 (/panel [open|status|stop] [--port N] [--no-open])",
		handler: async (args, ctx) => {
			captureContext(ctx);
			const { subcommand, flags } = parseArgs(args);

			if (subcommand === "stop") {
				if (!panel) {
					notify(ctx, "任务看板未运行", "info");
					return;
				}
				stopPanel();
				notify(ctx, "任务看板已停止", "info");
				return;
			}
			if (subcommand === "status") {
				if (!panel) notify(ctx, "任务看板未运行", "info");
				else notify(ctx, `任务看板运行中：${panel.url}`, "info");
				return;
			}

			if (!panel) {
				let port = 0;
				if (typeof flags.port === "string") {
					const parsedPort = Number.parseInt(flags.port, 10);
					if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
						notify(ctx, "--port 必须是 1-65535 的整数", "error");
						return;
					}
					port = parsedPort;
				}
				try {
					await startPanel(port);
				} catch (error) {
					notify(
						ctx,
						`启动任务看板失败：${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
					return;
				}
			}

			const url = panel!.url;
			if (flags["no-open"] === true) {
				notify(ctx, `任务看板已启动：${url}`, "info");
				return;
			}
			if (!openInBuiltInBrowser(ctx, url)) {
				notify(
					ctx,
					`任务看板已启动：${url}\n内置浏览器桥接未启用：请用 ~/.stepcode/ui-mod/launch-stepcode.cmd 启动 StepCode。`,
					"warning",
				);
			}
		},
	});

	pi.on("session_start", async (_event: any, ctx: any) => {
		captureContext(ctx);
		running = false;
		broadcast({ type: "reset" });
		broadcastStatus();
	});

	pi.on("session_shutdown", async () => {
		try {
			await board?.shutdown();
		} catch {
			// ignore board shutdown failures
		}
		board = null;
		stopPanel();
		running = false;
		latestCtx = null;
	});

	pi.on("agent_start", async (_event: any, ctx: any) => {
		captureContext(ctx);
		running = true;
		broadcastStatus();
	});

	pi.on("agent_settled", async (_event: any, ctx: any) => {
		captureContext(ctx);
		running = false;
		broadcastStatus();
	});

	pi.on("message_start", async (event: any, ctx: any) => {
		captureContext(ctx);
		const message = sanitizeMessage(event?.message);
		if (message) broadcast({ type: "message_start", message });
	});

	pi.on("message_update", async (event: any, ctx: any) => {
		captureContext(ctx);
		const message = sanitizeMessage(event?.message);
		if (message) broadcast({ type: "message_update", message });
	});

	pi.on("message_end", async (event: any, ctx: any) => {
		captureContext(ctx);
		const message = sanitizeMessage(event?.message);
		if (message) broadcast({ type: "message_end", message });
	});

	pi.on("tool_execution_start", async (event: any, ctx: any) => {
		captureContext(ctx);
		broadcast({
			type: "tool_start",
			toolCallId: event?.toolCallId ?? null,
			toolName: event?.toolName ?? "tool",
			args: previewValue(event?.args, 2000),
		});
	});

	pi.on("tool_execution_update", async (event: any, ctx: any) => {
		captureContext(ctx);
		broadcast({
			type: "tool_update",
			toolCallId: event?.toolCallId ?? null,
			toolName: event?.toolName ?? "tool",
			preview: previewValue(event?.partialResult, 2000),
		});
	});

	pi.on("tool_execution_end", async (event: any, ctx: any) => {
		captureContext(ctx);
		broadcast({
			type: "tool_end",
			toolCallId: event?.toolCallId ?? null,
			toolName: event?.toolName ?? "tool",
			isError: Boolean(event?.isError),
			preview: previewValue(event?.result, 4000),
		});
	});
}
