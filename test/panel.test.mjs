import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const panelModulePath = pathToFileURL(fileURLToPath(new URL("../panel/index.ts", import.meta.url))).href;
const fakeAgentPath = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));

test("/panel starts a local server, serves state, streams SSE and forwards input", async (t) => {
	const previousMod = process.env.STEPCODE_UI_MOD;
	const previousBoard = process.env.STEPCODE_PANEL_BOARD;
	const boardDir = mkdtempSync(join(tmpdir(), "panel-board-test-"));
	process.env.STEPCODE_UI_MOD = "open-browser";
	process.env.STEPCODE_PANEL_BOARD = join(boardDir, "board.json");
	t.after(() => {
		if (previousMod === undefined) delete process.env.STEPCODE_UI_MOD;
		else process.env.STEPCODE_UI_MOD = previousMod;
		if (previousBoard === undefined) delete process.env.STEPCODE_PANEL_BOARD;
		else process.env.STEPCODE_PANEL_BOARD = previousBoard;
		rmSync(boardDir, { recursive: true, force: true });
	});

	const mod = await import(`${panelModulePath}?t=${Date.now()}`);
	const commands = new Map();
	const handlers = new Map();
	const sentMessages = [];
	const notices = [];
	t.after(async () => {
		try {
			await handlers.get("session_shutdown")();
		} catch {
			// already stopped
		}
	});

	const fakePi = {
		registerCommand(name, definition) {
			commands.set(name, definition);
		},
		on(event, handler) {
			handlers.set(event, handler);
		},
		getSessionName() {
			return "test-session";
		},
		sendUserMessage(text, options) {
			sentMessages.push({ text, options });
			return Promise.resolve();
		},
	};

	let idle = true;
	let abortCalls = 0;
	const ctx = {
		mode: "rpc",
		cwd: "C:/work/demo",
		isIdle: () => idle,
		abort: () => {
			abortCalls += 1;
			idle = true;
		},
		ui: {
			notify(message, level, options) {
				notices.push({ message, level, options });
			},
		},
		sessionManager: {
			getBranch: () => [
				{
					type: "message",
					message: { role: "user", content: "history user", timestamp: 1 },
				},
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "history answer" }],
						model: "demo-model",
						provider: "demo",
						stopReason: "stop",
						timestamp: 2,
					},
				},
			],
		},
	};

	mod.default(fakePi);
	await handlers.get("session_start")({}, ctx);

	const command = commands.get("panel");
	assert.ok(command, "/panel command should be registered");
	await command.handler("", ctx);

	const markerNotice = notices.find((notice) => notice.message.startsWith("__stepcode_open_browser__:"));
	assert.ok(markerNotice, "should emit built-in browser marker");
	assert.equal(markerNotice.level, "info");
	assert.equal(markerNotice.options?.transient, true);

	const url = new URL(markerNotice.message.slice("__stepcode_open_browser__:".length));
	const token = url.searchParams.get("token");
	assert.ok(token, "panel URL should carry a token");
	const base = `http://${url.host}`;

	// Token auth and HTML page
	const forbidden = await fetch(`${base}/api/state`);
	assert.equal(forbidden.status, 403);
	const page = await fetch(url);
	assert.equal(page.status, 200);
	const html = await page.text();
	assert.match(html, /任务看板/);

	// State endpoint
	const state = await (await fetch(`${base}/api/state?token=${token}`)).json();
	assert.equal(state.sessionName, "test-session");
	assert.equal(state.cwd, "C:/work/demo");
	assert.equal(state.running, false);
	assert.equal(state.messages.length, 2);
	assert.equal(state.messages[0].content[0].text, "history user");
	assert.equal(state.messages[1].content[0].text, "history answer");

	// SSE stream: initial status, then forwarded message/tool events
	const abortController = new AbortController();
	const sseResponse = await fetch(`${base}/api/events?token=${token}`, {
		signal: abortController.signal,
	});
	assert.equal(sseResponse.status, 200);
	const reader = sseResponse.body.getReader();
	const decoder = new TextDecoder();
	let sseBuffer = "";
	const nextEvent = async () => {
		for (;;) {
			const index = sseBuffer.indexOf("\n\n");
			if (index >= 0) {
				const chunk = sseBuffer.slice(0, index);
				sseBuffer = sseBuffer.slice(index + 2);
				const line = chunk.split("\n").find((part) => part.startsWith("data: "));
				if (line) return JSON.parse(line.slice(6));
				continue;
			}
			const { value, done } = await reader.read();
			if (done) throw new Error("SSE stream closed unexpectedly");
			sseBuffer += decoder.decode(value, { stream: true });
		}
	};

	const initialStatus = await nextEvent();
	assert.equal(initialStatus.type, "status");
	assert.equal(initialStatus.running, false);
	const initialBoard = await nextEvent();
	assert.equal(initialBoard.type, "board");
	assert.deepEqual(initialBoard.board.tasks, []);

	await handlers.get("message_update")(
		{ message: { role: "assistant", content: [{ type: "text", text: "streaming..." }] } },
		ctx,
	);
	const updateEvent = await nextEvent();
	assert.equal(updateEvent.type, "message_update");
	assert.equal(updateEvent.message.content[0].text, "streaming...");

	await handlers.get("tool_execution_start")(
		{ toolCallId: "tool-1", toolName: "bash", args: { command: "echo hi" } },
		ctx,
	);
	const toolEvent = await nextEvent();
	assert.equal(toolEvent.type, "tool_start");
	assert.equal(toolEvent.toolName, "bash");
	assert.match(toolEvent.args, /echo hi/);

	abortController.abort();
	await reader.cancel().catch(() => {});

	// Send while idle: no deliverAs
	const idleSend = await (
		await fetch(`${base}/api/send?token=${token}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: "hello", mode: "steer" }),
		})
	).json();
	assert.deepEqual(idleSend, { ok: true, idle: true, deliverAs: null });
	assert.equal(sentMessages.length, 1);
	assert.equal(sentMessages[0].text, "hello");
	assert.equal(sentMessages[0].options.source, "rpc");
	assert.equal(sentMessages[0].options.expandPromptTemplates, true);
	assert.equal(sentMessages[0].options.deliverAs, undefined);

	// Send while busy: honor followUp
	idle = false;
	const busySend = await (
		await fetch(`${base}/api/send?token=${token}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: "later", mode: "followUp" }),
		})
	).json();
	assert.deepEqual(busySend, { ok: true, idle: false, deliverAs: "followUp" });
	assert.equal(sentMessages[1].options.deliverAs, "followUp");

	// Abort
	const abortResponse = await (await fetch(`${base}/api/abort?token=${token}`, { method: "POST" })).json();
	assert.deepEqual(abortResponse, { ok: true });
	assert.equal(abortCalls, 1);

	// Stop via command and session_shutdown cleanup
	await command.handler("stop", ctx);
	await assert.rejects(fetch(`${base}/api/state?token=${token}`));
	assert.equal(panelNoticeCount(notices, "任务看板已停止"), 1);
	await handlers.get("session_shutdown")();
});

test("board auto-dispatches todo tasks through ACP and records a timeline", async (t) => {
	const previousMod = process.env.STEPCODE_UI_MOD;
	const previousBoard = process.env.STEPCODE_PANEL_BOARD;
	const previousBin = process.env.STEPCODE_BIN;
	const previousArgs = process.env.STEPCODE_PANEL_STEP_ARGS;
	const root = mkdtempSync(join(tmpdir(), "panel-board-flow-"));
	const work = join(root, "work");
	mkdirSync(work, { recursive: true });
	process.env.STEPCODE_UI_MOD = "open-browser";
	process.env.STEPCODE_PANEL_BOARD = join(root, "board.json");
	process.env.STEPCODE_BIN = process.execPath;
	process.env.STEPCODE_PANEL_STEP_ARGS = JSON.stringify([fakeAgentPath]);
	t.after(() => {
		if (previousMod === undefined) delete process.env.STEPCODE_UI_MOD;
		else process.env.STEPCODE_UI_MOD = previousMod;
		if (previousBoard === undefined) delete process.env.STEPCODE_PANEL_BOARD;
		else process.env.STEPCODE_PANEL_BOARD = previousBoard;
		if (previousBin === undefined) delete process.env.STEPCODE_BIN;
		else process.env.STEPCODE_BIN = previousBin;
		if (previousArgs === undefined) delete process.env.STEPCODE_PANEL_STEP_ARGS;
		else process.env.STEPCODE_PANEL_STEP_ARGS = previousArgs;
		rmSync(root, { recursive: true, force: true });
	});

	const mod = await import(`${panelModulePath}?board=${Date.now()}`);
	const commands = new Map();
	const handlers = new Map();
	const notices = [];
	t.after(async () => {
		try {
			await handlers.get("session_shutdown")();
		} catch {
			// already stopped
		}
	});
	const fakePi = {
		registerCommand(name, definition) {
			commands.set(name, definition);
		},
		on(event, handler) {
			handlers.set(event, handler);
		},
		getSessionName: () => "board-session",
		sendUserMessage: () => Promise.resolve(),
	};
	const ctx = {
		mode: "rpc",
		cwd: work,
		isIdle: () => true,
		abort: () => {},
		ui: {
			notify(message, level, options) {
				notices.push({ message, level, options });
			},
		},
		sessionManager: { getBranch: () => [] },
	};
	mod.default(fakePi);
	await handlers.get("session_start")({}, ctx);
	await commands.get("panel").handler("", ctx);
	const markerNotice = notices.find((notice) => notice.message.startsWith("__stepcode_open_browser__:"));
	assert.ok(markerNotice);
	const url = new URL(markerNotice.message.slice("__stepcode_open_browser__:".length));
	const token = url.searchParams.get("token");
	const base = `http://${url.host}`;

	const request = async (path, options = {}) => {
		const response = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}token=${token}`, {
			...options,
			headers: options.body ? { "Content-Type": "application/json" } : undefined,
		});
		return response.json();
	};
	const waitForStatus = async (id, status, timeoutMs = 8000) => {
		const deadline = Date.now() + timeoutMs;
		let last = null;
		while (Date.now() < deadline) {
			const board = await request("/api/board");
			last = board.tasks.find((task) => task.id === id) ?? null;
			if (last?.status === status) return last;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error(`task ${id} did not reach ${status}: ${JSON.stringify(last)}`);
	};

	const initial = await request("/api/board");
	assert.equal(initial.settings.autoDispatch, true);
	assert.deepEqual(initial.tasks, []);

	const created = await request("/api/tasks", {
		method: "POST",
		body: JSON.stringify({ title: "ACP 任务", prompt: "board prompt", cwd: work, status: "planning" }),
	});
	assert.equal(created.ok, true);
	assert.equal(created.task.status, "planning");
	const id = created.task.id;

	// Move to todo -> auto dispatch -> review
	const moved = await request(`/api/tasks/${id}`, {
		method: "PATCH",
		body: JSON.stringify({ status: "todo" }),
	});
	assert.equal(moved.ok, true);
	const reviewed = await waitForStatus(id, "review");
	assert.match(reviewed.result.text, /echo:board prompt/);
	assert.equal(reviewed.attempts, 1);
	assert.match(reviewed.sessionId, /^fake-session-/);
	assert.ok(reviewed.timeline.some((item) => item.type === "dispatched"));
	assert.ok(reviewed.timeline.some((item) => item.type === "completed"));

	// Manual start on a planning task
	const planning = await request("/api/tasks", {
		method: "POST",
		body: JSON.stringify({ prompt: "start me", cwd: work, status: "planning" }),
	});
	const started = await request(`/api/tasks/${planning.task.id}/start`, { method: "POST" });
	assert.equal(started.ok, true);
	const startedReview = await waitForStatus(planning.task.id, "review");
	assert.match(startedReview.result.text, /echo:start me/);

	// Failed task becomes blocked with an error timeline
	const failing = await request("/api/tasks", {
		method: "POST",
		body: JSON.stringify({ prompt: "[fail-once] fail me", cwd: work, status: "todo" }),
	});
	const blocked = await waitForStatus(failing.task.id, "blocked");
	assert.match(blocked.error, /transient failure/);
	assert.ok(blocked.timeline.some((item) => item.type === "failed"));

	// Settings + delete
	const settings = await request("/api/board/settings", {
		method: "POST",
		body: JSON.stringify({ autoDispatch: false, maxConcurrent: 2 }),
	});
	assert.equal(settings.ok, true);
	assert.deepEqual(settings.settings, { maxConcurrent: 2, autoDispatch: false });

	const removed = await request(`/api/tasks/${id}`, { method: "DELETE" });
	assert.equal(removed.ok, true);
	const finalBoard = await request("/api/board");
	assert.ok(!finalBoard.tasks.some((task) => task.id === id));

	await handlers.get("session_shutdown")();
});

test("lists historical StepCode sessions and imports or resumes them as tasks", async (t) => {
	const previousMod = process.env.STEPCODE_UI_MOD;
	const previousBoard = process.env.STEPCODE_PANEL_BOARD;
	const previousBin = process.env.STEPCODE_BIN;
	const previousArgs = process.env.STEPCODE_PANEL_STEP_ARGS;
	const previousSessions = process.env.STEPCODE_SESSIONS_DIR;
	const root = mkdtempSync(join(tmpdir(), "panel-session-flow-"));
	const work = join(root, "work");
	const sessionsDir = join(root, "sessions");
	const cwdDir = join(sessionsDir, "--work--");
	mkdirSync(work, { recursive: true });
	mkdirSync(cwdDir, { recursive: true });
	const sessionId = "11111111-2222-3333-4444-555555555555";
	const sessionFile = join(cwdDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
	writeFileSync(
		sessionFile,
		[
			JSON.stringify({
				type: "session",
				version: 3,
				id: sessionId,
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: work,
			}),
			JSON.stringify({
				type: "session_info",
				id: "s1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				name: "历史任务",
			}),
			JSON.stringify({
				type: "message",
				id: "s2",
				parentId: "s1",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: {
					role: "user",
					content: [{ type: "text", text: "请修复登录" }],
					timestamp: 1767225602000,
				},
			}),
			JSON.stringify({
				type: "message",
				id: "s3",
				parentId: "s2",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "已修复登录问题" }],
					model: "demo-model",
					provider: "demo",
					stopReason: "stop",
					timestamp: 1767225603000,
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);
	process.env.STEPCODE_UI_MOD = "open-browser";
	process.env.STEPCODE_PANEL_BOARD = join(root, "board.json");
	process.env.STEPCODE_BIN = process.execPath;
	process.env.STEPCODE_PANEL_STEP_ARGS = JSON.stringify([fakeAgentPath]);
	process.env.STEPCODE_SESSIONS_DIR = sessionsDir;
	t.after(() => {
		if (previousMod === undefined) delete process.env.STEPCODE_UI_MOD;
		else process.env.STEPCODE_UI_MOD = previousMod;
		if (previousBoard === undefined) delete process.env.STEPCODE_PANEL_BOARD;
		else process.env.STEPCODE_PANEL_BOARD = previousBoard;
		if (previousBin === undefined) delete process.env.STEPCODE_BIN;
		else process.env.STEPCODE_BIN = previousBin;
		if (previousArgs === undefined) delete process.env.STEPCODE_PANEL_STEP_ARGS;
		else process.env.STEPCODE_PANEL_STEP_ARGS = previousArgs;
		if (previousSessions === undefined) delete process.env.STEPCODE_SESSIONS_DIR;
		else process.env.STEPCODE_SESSIONS_DIR = previousSessions;
		rmSync(root, { recursive: true, force: true });
	});

	const mod = await import(`${panelModulePath}?sessions=${Date.now()}`);
	const commands = new Map();
	const handlers = new Map();
	const notices = [];
	const fakePi = {
		registerCommand(name, definition) {
			commands.set(name, definition);
		},
		on(event, handler) {
			handlers.set(event, handler);
		},
		getSessionName: () => "session-flow",
		sendUserMessage: () => Promise.resolve(),
	};
	const ctx = {
		mode: "rpc",
		cwd: work,
		isIdle: () => true,
		abort: () => {},
		ui: {
			notify(message, level, options) {
				notices.push({ message, level, options });
			},
		},
		sessionManager: { getBranch: () => [] },
	};
	t.after(async () => {
		try {
			await handlers.get("session_shutdown")();
		} catch {
			// already stopped
		}
	});
	mod.default(fakePi);
	await handlers.get("session_start")({}, ctx);
	await commands.get("panel").handler("", ctx);
	const markerNotice = notices.find((notice) => notice.message.startsWith("__stepcode_open_browser__:"));
	const url = new URL(markerNotice.message.slice("__stepcode_open_browser__:".length));
	const token = url.searchParams.get("token");
	const base = `http://${url.host}`;
	const request = async (path, options = {}) => {
		const response = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}token=${token}`, {
			...options,
			headers: options.body ? { "Content-Type": "application/json" } : undefined,
		});
		return response.json();
	};

	const listed = await request("/api/sessions");
	assert.equal(listed.ok, true);
	assert.equal(listed.sessions.length, 1);
	assert.equal(listed.sessions[0].id, sessionId);
	assert.equal(listed.sessions[0].title, "历史任务");
	assert.equal(listed.sessions[0].lastUserPrompt, "请修复登录");

	const detail = await request(`/api/sessions/${sessionId}`);
	assert.equal(detail.ok, true);
	assert.equal(detail.session.title, "历史任务");
	assert.ok(detail.session.timeline.some((item) => item.type === "user" && item.message.includes("请修复登录")));
	assert.ok(detail.session.timeline.some((item) => item.type === "assistant" && item.message.includes("已修复")));

	const imported = await request(`/api/sessions/${sessionId}/import`, {
		method: "POST",
		body: JSON.stringify({ prompt: "重新执行", status: "planning" }),
	});
	assert.equal(imported.ok, true);
	assert.equal(imported.task.status, "planning");
	assert.equal(imported.task.sourceSessionId, sessionId);
	assert.equal(imported.task.prompt, "重新执行");
	assert.ok(imported.task.timeline.some((item) => item.type === "imported"));

	const resumed = await request(`/api/sessions/${sessionId}/import`, {
		method: "POST",
		body: JSON.stringify({ resume: true, status: "todo", prompt: "继续修复" }),
	});
	assert.equal(resumed.ok, true);
	assert.equal(resumed.task.resumeSessionId, sessionId);
	assert.equal(resumed.task.sourceSessionId, sessionId);
	assert.ok(resumed.task.timeline.some((item) => item.type === "resume"));

	let task = null;
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline) {
		const board = await request("/api/board");
		task = board.tasks.find((item) => item.id === resumed.task.id);
		if (task && (task.status === "review" || task.status === "blocked")) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.equal(task?.status, "review", JSON.stringify(task));
	assert.equal(task.sessionId, sessionId);
	assert.match(task.result.text, /echo:继续修复/);
	assert.ok(task.timeline.some((item) => item.type === "dispatched" && item.message.includes("续接会话")));

	await handlers.get("session_shutdown")();
});

function panelNoticeCount(notices, text) {
	return notices.filter((notice) => notice.message === text).length;
}
