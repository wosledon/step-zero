/**
 * Read-only access to StepCode session history under
 * ~/.stepcode/agent/sessions/<cwd>/<timestamp>_<id>.jsonl.
 *
 * Summaries are cached by mtime/size and read from the head/tail of each file
 * so listing many sessions stays cheap. Full detail is read on demand.
 */
import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const HEAD_TAIL_BYTES = 256 * 1024;
const MAX_TIMELINE_ITEMS = 2000;

function defaultSessionsDir() {
	const configured = process.env.STEPCODE_SESSIONS_DIR?.trim();
	if (configured) return configured;
	return join(homedir(), ".stepcode", "agent", "sessions");
}

function truncate(text, limit) {
	if (!text) return "";
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n… (${text.length - limit} more chars)`;
}

function preview(text, limit = 160) {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	if (flat.length <= limit) return flat;
	return `${flat.slice(0, limit)}…`;
}

function extractText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "toolCall" && typeof block.name === "string") parts.push(`[tool:${block.name}]`);
	}
	return parts.join("\n");
}

function parseLines(text) {
	const entries = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value = JSON.parse(line);
			if (value && typeof value === "object" && !Array.isArray(value)) entries.push(value);
		} catch {
			// skip truncated or malformed lines
		}
	}
	return entries;
}

function readHeadTail(file) {
	const fd = openSync(file, "r");
	try {
		const stat = statSync(file);
		const size = stat.size;
		if (size <= HEAD_TAIL_BYTES * 2) {
			const buffer = Buffer.alloc(size);
			if (size > 0) readSync(fd, buffer, 0, size, 0);
			return { head: buffer.toString("utf8"), tail: null };
		}
		const headBuffer = Buffer.alloc(HEAD_TAIL_BYTES);
		readSync(fd, headBuffer, 0, HEAD_TAIL_BYTES, 0);
		const tailBuffer = Buffer.alloc(HEAD_TAIL_BYTES);
		readSync(fd, tailBuffer, 0, HEAD_TAIL_BYTES, size - HEAD_TAIL_BYTES);
		return { head: headBuffer.toString("utf8"), tail: tailBuffer.toString("utf8") };
	} finally {
		closeSync(fd);
	}
}

function summarizeFile(file) {
	const stat = statSync(file);
	const { head, tail } = readHeadTail(file);
	const headEntries = parseLines(head);
	let tailEntries = [];
	if (tail) {
		const newline = tail.indexOf("\n");
		tailEntries = parseLines(newline >= 0 ? tail.slice(newline + 1) : "");
	}

	let header = null;
	let title = null;
	let firstUser = null;
	let lastUser = null;
	let model = null;

	const visit = (entry, fromTail) => {
		if (entry.type === "session" && !header && !fromTail) {
			header = entry;
			return;
		}
		if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
			title = entry.name.trim();
			return;
		}
		if (entry.type === "model_change" && entry.modelId) {
			model = String(entry.modelId);
			return;
		}
		if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			const message = entry.message;
			if (message.role === "user") {
				const text = extractText(message.content).trim();
				if (text) {
					if (!firstUser) firstUser = text;
					lastUser = text;
				}
			} else if (message.role === "assistant" && !model && message.model) {
				model = String(message.model);
			}
		}
	};

	for (const entry of headEntries) visit(entry, false);
	for (const entry of tailEntries) visit(entry, true);

	const id =
		header?.id ||
		/_([0-9a-f-]{36})\.jsonl$/i.exec(basename(file))?.[1] ||
		basename(file, ".jsonl");
	if (
		header?.origin === "subagent" ||
		id.startsWith("subagent-") ||
		id.startsWith("workflow-")
	) {
		return null;
	}

	return {
		id,
		path: file,
		cwd: header?.cwd ?? null,
		title: title || (firstUser ? preview(firstUser, 80) : `会话 ${id.slice(0, 8)}`),
		model: model || null,
		createdAt: header?.timestamp || new Date(stat.mtimeMs).toISOString(),
		updatedAt: new Date(stat.mtimeMs).toISOString(),
		size: stat.size,
		lastUserPrompt: lastUser ? truncate(lastUser, 4000) : null,
	};
}

function buildDetail(summary) {
	const raw = readFileSync(summary.path, "utf8");
	const entries = parseLines(raw);
	const timeline = [];
	let lastUserPrompt = summary.lastUserPrompt;

	const push = (item) => {
		timeline.push(item);
		if (timeline.length > MAX_TIMELINE_ITEMS) timeline.shift();
	};

	if (summary.createdAt) {
		push({
			at: summary.createdAt,
			type: "created",
			message: `会话开始${summary.cwd ? ` · ${summary.cwd}` : ""}`,
		});
	}

	for (const entry of entries) {
		const at = entry.timestamp || null;
		switch (entry.type) {
			case "message": {
				const message = entry.message;
				if (!message || typeof message !== "object") break;
				if (message.role === "user") {
					const text = extractText(message.content).trim();
					if (!text) break;
					lastUserPrompt = truncate(text, 4000);
					push({
						at,
						type: "user",
						message: `用户：${preview(text)}`,
						detail: truncate(text, 20000),
					});
				} else if (message.role === "assistant") {
					const blocks = Array.isArray(message.content) ? message.content : [];
					const text = blocks
						.filter((block) => block?.type === "text" && typeof block.text === "string")
						.map((block) => block.text)
						.join("\n")
						.trim();
					const tools = blocks
						.filter((block) => block?.type === "toolCall" && block.name)
						.map((block) => block.name);
					const parts = [];
					if (text) parts.push(preview(text));
					if (tools.length) parts.push(`工具: ${tools.join(", ")}`);
					push({
						at,
						type: "assistant",
						message: `助手：${parts.join(" · ") || "（空回复）"}`,
						...(text ? { detail: truncate(text, 20000) } : {}),
						...(message.model ? { meta: String(message.model) } : {}),
					});
				} else if (message.role === "toolResult") {
					const text = extractText(message.content).trim();
					push({
						at,
						type: "tool",
						message: `工具结果${message.toolName ? ` ${message.toolName}` : ""}${message.isError ? "（错误）" : ""}：${preview(text, 140)}`,
						...(text ? { detail: truncate(text, 4000) } : {}),
						...(message.isError ? { level: "error" } : {}),
					});
				}
				break;
			}
			case "session_info":
				if (entry.name) push({ at, type: "status", message: `重命名：${entry.name}` });
				break;
			case "model_change":
				push({
					at,
					type: "info",
					message: `模型：${entry.provider ? `${entry.provider}/` : ""}${entry.modelId ?? ""}`,
				});
				break;
			case "thinking_level_change":
				push({ at, type: "info", message: `推理强度：${entry.thinkingLevel}` });
				break;
			case "compaction":
				push({
					at,
					type: "status",
					message: `上下文压缩${entry.summary ? `：${preview(entry.summary)}` : ""}`,
				});
				break;
			case "label":
				if (entry.label) push({ at, type: "info", message: `标记：${entry.label}` });
				break;
			case "custom_message":
				if (entry.display) {
					const text = extractText(entry.content).trim();
					if (text) {
						push({
							at,
							type: "info",
							message: `${entry.customType || "自定义"}：${preview(text)}`,
							detail: truncate(text, 4000),
						});
					}
				}
				break;
			default:
				break;
		}
	}

	return { ...summary, lastUserPrompt, timeline };
}

function collectJsonlFiles(dir, out = []) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) collectJsonlFiles(path, out);
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
	}
	return out;
}

export function createSessionStore({
	sessionsDir = defaultSessionsDir(),
	log = () => {},
} = {}) {
	const summaryCache = new Map();
	const detailCache = new Map();

	function list() {
		if (!existsSync(sessionsDir)) return [];
		const files = collectJsonlFiles(sessionsDir);
		const seen = new Set();
		const sessions = [];
		for (const file of files) {
			seen.add(file);
			let stat;
			try {
				stat = statSync(file);
			} catch {
				continue;
			}
			const cached = summaryCache.get(file);
			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
				if (cached.summary) sessions.push(cached.summary);
				continue;
			}
			try {
				const summary = summarizeFile(file);
				summaryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
				if (summary) sessions.push(summary);
			} catch (error) {
				log(`[sessions] failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`);
				summaryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, summary: null });
			}
		}
		for (const cachedPath of summaryCache.keys()) {
			if (!seen.has(cachedPath)) {
				summaryCache.delete(cachedPath);
				detailCache.delete(cachedPath);
			}
		}
		sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
		return sessions;
	}

	function findSummary(id) {
		return list().find((session) => session.id === id) ?? null;
	}

	function get(id) {
		const summary = findSummary(id);
		if (!summary) return null;
		let stat;
		try {
			stat = statSync(summary.path);
		} catch {
			return null;
		}
		const cached = detailCache.get(summary.path);
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
			return cached.detail;
		}
		const detail = buildDetail(summary);
		detailCache.set(summary.path, { mtimeMs: stat.mtimeMs, size: stat.size, detail });
		return detail;
	}

	return { sessionsDir, list, findSummary, get };
}
