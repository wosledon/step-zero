#!/usr/bin/env node
/**
 * Fake ACP agent for scheduler tests.
 *
 * Prompt directives:
 *   [delay:150]     wait 150ms before answering
 *   [hang]          never answer (test timeout/cancel)
 *   [fail-once]     fail the first attempt for this exact prompt
 *   [permission]    ask the client for permission before answering
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const decoder = new StringDecoder("utf8");
let buffer = "";
let nextRequestId = 1;
let sessionSeq = 0;
const sessions = new Map();
const pendingClientRequests = new Map();

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function trace(kind, text) {
	const file = process.env.FAKE_ACP_TRACE;
	if (!file) return;
	appendFileSync(file, `${JSON.stringify({ t: Date.now(), kind, text, pid: process.pid })}\n`);
}

function attemptKey(text) {
	return Buffer.from(text).toString("base64url").slice(0, 80);
}

function bumpAttempt(text) {
	const dir = process.env.FAKE_ACP_STATE_DIR;
	if (!dir) return 1;
	const file = join(dir, `attempt-${attemptKey(text)}.json`);
	let count = 0;
	try {
		count = JSON.parse(readFileSync(file, "utf8")).count ?? 0;
	} catch {
		count = 0;
	}
	count += 1;
	writeFileSync(file, JSON.stringify({ count }), "utf8");
	return count;
}

function configOptions(session) {
	return [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: session.model,
			options: [
				{
					group: "step",
					name: "step",
					options: [
						{ value: '["step","step-5"]', name: "step-5" },
						{ value: '["step","step-3.7-flash"]', name: "step-3.7-flash" },
					],
				},
			],
		},
		{
			id: "thinking_level",
			name: "Thinking level",
			category: "thought_level",
			type: "select",
			currentValue: session.thinking,
			options: [
				{ value: "off", name: "off" },
				{ value: "low", name: "low" },
				{ value: "medium", name: "medium" },
				{ value: "high", name: "high" },
			],
		},
	];
}

function sessionUpdate(sessionId, update) {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function emitText(session, text) {
	sessionUpdate(session.id, {
		sessionUpdate: "agent_message_chunk",
		content: { type: "text", text },
	});
}

function createSession(cwd, id) {
	sessionSeq += 1;
	const session = {
		id: id ?? `fake-session-${sessionSeq}-${process.pid}`,
		cwd,
		model: '["step","step-5"]',
		thinking: "high",
		pending: null,
	};
	sessions.set(session.id, session);
	return session;
}

function handlePrompt(message, session, text) {
	const requestId = message.id;
	let ended = false;
	const finish = (result) => {
		if (session.pending?.id === requestId) session.pending = null;
		send({ jsonrpc: "2.0", id: requestId, result });
	};
	const endTrace = () => {
		if (ended) return;
		ended = true;
		trace("end", text);
	};
	const succeed = (reply = text) => {
		endTrace();
		if (reply) emitText(session, reply);
		sessionUpdate(session.id, { sessionUpdate: "usage_update", used: 100, size: 1000 });
		finish({ stopReason: "end_turn" });
	};

	trace("start", text);
	session.pending = {
		id: requestId,
		text,
		timer: null,
		cancel() {
			if (this.timer) clearTimeout(this.timer);
			endTrace();
			finish({ stopReason: "cancelled" });
		},
	};

	if (text.includes("[hang]")) return;

	if (text.includes("[fail-once]")) {
		const count = bumpAttempt(text);
		if (count === 1) {
			endTrace();
			if (session.pending?.id === requestId) session.pending = null;
			send({
				jsonrpc: "2.0",
				id: requestId,
				error: { code: -32000, message: "transient failure (attempt 1)" },
			});
			return;
		}
		succeed("recovered");
		return;
	}

	if (text.includes("[permission]")) {
		const reqId = nextRequestId++;
		pendingClientRequests.set(reqId, (response) => {
			pendingClientRequests.delete(reqId);
			const outcome = response?.result?.outcome;
			const optionId = outcome?.outcome === "selected" ? outcome.optionId : "";
			const allowed = typeof optionId === "string" && optionId.startsWith("allow");
			succeed(allowed ? "allowed" : "rejected");
		});
		send({
			jsonrpc: "2.0",
			id: reqId,
			method: "session/request_permission",
			params: {
				sessionId: session.id,
				toolCall: { toolCallId: "fake-tool", title: "fake tool", kind: "execute" },
				options: [
					{ optionId: "allow-1", name: "Allow", kind: "allow_once" },
					{ optionId: "reject-1", name: "Reject", kind: "reject_once" },
				],
			},
		});
		return;
	}

	const delayMatch = /\[delay:(\d+)\]/.exec(text);
	if (delayMatch) {
		const delay = Number(delayMatch[1]);
		session.pending.timer = setTimeout(() => {
			succeed(`echo:${text}|model=${session.model}|thinking=${session.thinking}`);
		}, delay);
		return;
	}

	sessionUpdate(session.id, {
		sessionUpdate: "agent_thought_chunk",
		content: { type: "text", text: "thinking" },
	});
	succeed(`echo:${text}|model=${session.model}|thinking=${session.thinking}`);
}

function handleMessage(message) {
	if (message.method !== undefined && message.id !== undefined) {
		const { id, method, params } = message;
		if (method === "initialize") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: 1,
					agentInfo: { name: "fake-acp", version: "0.1.0" },
					agentCapabilities: {},
					authMethods: [],
				},
			});
			return;
		}
		if (method === "session/new") {
			const session = createSession(params?.cwd ?? process.cwd());
			send({
				jsonrpc: "2.0",
				id,
				result: { sessionId: session.id, configOptions: configOptions(session) },
			});
			return;
		}
		if (method === "session/resume") {
			const sessionId = params?.sessionId;
			if (!sessionId) {
				send({ jsonrpc: "2.0", id, error: { code: -32000, message: "sessionId is required" } });
				return;
			}
			const session =
				sessions.get(sessionId) ?? createSession(params?.cwd ?? process.cwd(), sessionId);
			send({ jsonrpc: "2.0", id, result: { configOptions: configOptions(session) } });
			return;
		}
		if (method === "session/set_config_option") {
			const session = sessions.get(params?.sessionId);
			if (!session) {
				send({ jsonrpc: "2.0", id, error: { code: -32000, message: "unknown session" } });
				return;
			}
			if (params.configId === "model") {
				session.model = params.value;
				session.thinking = "high";
			} else if (params.configId === "thinking_level") {
				session.thinking = params.value;
			}
			send({ jsonrpc: "2.0", id, result: { configOptions: configOptions(session) } });
			return;
		}
		if (method === "session/prompt") {
			const session = sessions.get(params?.sessionId);
			if (!session) {
				send({ jsonrpc: "2.0", id, error: { code: -32000, message: "unknown session" } });
				return;
			}
			const text = Array.isArray(params?.prompt)
				? params.prompt.map((block) => block?.text ?? "").join("")
				: "";
			handlePrompt(message, session, text);
			return;
		}
		if (method === "session/close") {
			const session = sessions.get(params?.sessionId);
			if (session?.pending) {
				if (session.pending.timer) clearTimeout(session.pending.timer);
				session.pending = null;
			}
			sessions.delete(params?.sessionId);
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		}
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
		return;
	}

	if (message.method !== undefined) {
		if (message.method === "session/cancel") {
			const session = sessions.get(message.params?.sessionId);
			session?.pending?.cancel();
		}
		return;
	}

	if (message.id !== undefined) {
		const callback = pendingClientRequests.get(message.id);
		if (callback) callback(message);
	}
}

process.stdin.on("data", (chunk) => {
	buffer += decoder.write(chunk);
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const line = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (trimmed.trim()) {
			try {
				handleMessage(JSON.parse(trimmed));
			} catch {
				// ignore malformed input in the fake agent
			}
		}
		index = buffer.indexOf("\n");
	}
});

process.stdin.on("end", () => {
	for (const session of sessions.values()) {
		if (session.pending?.timer) clearTimeout(session.pending.timer);
	}
	process.exit(0);
});
