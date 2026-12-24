/**
 * Task board backed by ACP workers.
 *
 * Tasks live in a JSON file and move through:
 *   planning -> todo -> in_progress -> review -> done -> archived
 *                    \-> blocked (failure/cancel)
 *
 * When autoDispatch is enabled, `pump()` pulls the oldest todo task for each
 * free concurrency slot and runs it through AcpWorker (step --mode acp).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AcpWorker } from "./worker.mjs";

export const STATUSES = [
	"planning",
	"todo",
	"in_progress",
	"review",
	"blocked",
	"done",
	"archived",
];

export const STATUS_LABELS = {
	planning: "待规划",
	todo: "待办",
	in_progress: "进行中",
	review: "审核中",
	blocked: "已阻塞",
	done: "已完成",
	archived: "已归档",
};

const DEFAULT_TIMEOUT_MS = 600000;
const MAX_TIMELINE = 500;

function defaultBoardFile() {
	const configured = process.env.STEPCODE_PANEL_BOARD?.trim();
	if (configured) return configured;
	return join(homedir(), ".stepcode", "panel", "board.json");
}

function defaultStepBin() {
	const configured = process.env.STEPCODE_BIN?.trim();
	if (configured) return configured;
	const candidate = join(
		homedir(),
		".stepcode",
		"bin",
		process.platform === "win32" ? "step.exe" : "step",
	);
	return existsSync(candidate) ? candidate : "step";
}

function defaultStepArgs() {
	const configured = process.env.STEPCODE_PANEL_STEP_ARGS?.trim();
	if (configured) {
		try {
			const parsed = JSON.parse(configured);
			if (Array.isArray(parsed)) return parsed.map(String);
		} catch {
			// fall back to whitespace splitting
		}
		return configured.split(/\s+/).filter(Boolean);
	}
	return ["--mode", "acp"];
}

function nowIso() {
	return new Date().toISOString();
}

function formatDuration(ms) {
	if (ms == null || !Number.isFinite(ms)) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`;
}

function clampConcurrency(value, fallback = 1) {
	const number = Number(value);
	if (!Number.isInteger(number)) return fallback;
	return Math.min(8, Math.max(1, number));
}

function parseTimeout(value) {
	if (value === undefined || value === null || value === "") return undefined;
	const number = Number(value);
	if (!Number.isFinite(number) || number <= 0) throw new Error("timeoutMs 必须是正数");
	return Math.trunc(number);
}

function normalizeStoredTask(raw) {
	if (!raw || typeof raw !== "object") return null;
	const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
	if (!prompt.trim()) return null;
	const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
	if (!id) return null;
	const status = STATUSES.includes(raw.status) ? raw.status : "planning";
	const task = {
		id,
		title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : prompt.trim().slice(0, 60),
		prompt,
		cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd : process.cwd(),
		status,
		createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
		attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
		timeline: Array.isArray(raw.timeline) ? raw.timeline.slice(-MAX_TIMELINE) : [],
	};
	if (raw.model !== undefined) task.model = String(raw.model);
	if (raw.thinking !== undefined) task.thinking = String(raw.thinking);
	if (raw.timeoutMs !== undefined) task.timeoutMs = Number(raw.timeoutMs);
	if (raw.permission === "allow" || raw.permission === "reject") task.permission = raw.permission;
	if (raw.startedAt) task.startedAt = String(raw.startedAt);
	if (raw.finishedAt) task.finishedAt = String(raw.finishedAt);
	if (raw.error) task.error = String(raw.error);
	if (raw.progressText) task.progressText = String(raw.progressText);
	if (raw.result && typeof raw.result === "object") task.result = raw.result;
	if (raw.usage && typeof raw.usage === "object") task.usage = raw.usage;
	if (raw.sessionId) task.sessionId = String(raw.sessionId);
	if (raw.sourceSessionId) task.sourceSessionId = String(raw.sourceSessionId);
	if (raw.resumeSessionId) task.resumeSessionId = String(raw.resumeSessionId);

	if (task.status === "in_progress") {
		task.status = "blocked";
		task.error = "上次运行中断";
		task.finishedAt = nowIso();
		task.timeline.push({
			at: nowIso(),
			type: "failed",
			message: "服务重启，任务运行中断",
		});
	}
	return task;
}

export function createBoard({
	broadcast = () => {},
	getDefaultCwd = () => process.cwd(),
	log = () => {},
	dataFile = defaultBoardFile(),
	stepBin = defaultStepBin(),
	stepArgs = defaultStepArgs(),
	env = process.env,
} = {}) {
	const activeRuns = new Map();
	let state = loadState();

	function loadState() {
		let data = null;
		try {
			if (existsSync(dataFile)) {
				data = JSON.parse(readFileSync(dataFile, "utf8"));
			}
		} catch (error) {
			log(`[board] failed to read ${dataFile}: ${error instanceof Error ? error.message : String(error)}`);
			data = null;
		}
		const settings = {
			maxConcurrent: clampConcurrency(data?.settings?.maxConcurrent, 1),
			autoDispatch: data?.settings?.autoDispatch !== false,
		};
		const tasks = Array.isArray(data?.tasks)
			? data.tasks.map(normalizeStoredTask).filter(Boolean)
			: [];
		let nextId = Number.isInteger(data?.nextId) && data.nextId > 0 ? data.nextId : 1;
		for (const task of tasks) {
			const match = /^task-(\d+)$/.exec(task.id);
			if (match) nextId = Math.max(nextId, Number(match[1]) + 1);
		}
		return { settings, tasks, nextId };
	}

	function saveState() {
		try {
			mkdirSync(dirname(dataFile), { recursive: true });
			const serialized = JSON.stringify(state, null, 2);
			const temporary = `${dataFile}.tmp`;
			writeFileSync(temporary, serialized, "utf8");
			try {
				renameSync(temporary, dataFile);
			} catch {
				writeFileSync(dataFile, serialized, "utf8");
			}
		} catch (error) {
			log(`[board] failed to save ${dataFile}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	function touch(task) {
		task.updatedAt = nowIso();
	}

	function pushTimeline(task, type, message, data) {
		if (!Array.isArray(task.timeline)) task.timeline = [];
		task.timeline.push({
			at: nowIso(),
			type,
			message,
			...(data !== undefined ? { data } : {}),
		});
		if (task.timeline.length > MAX_TIMELINE) {
			task.timeline = task.timeline.slice(-MAX_TIMELINE);
		}
		touch(task);
	}

	function taskSnapshot(task) {
		return { ...task, active: activeRuns.has(task.id) };
	}

	function boardSnapshot() {
		return {
			settings: { ...state.settings },
			tasks: state.tasks.map(taskSnapshot),
			activeIds: [...activeRuns.keys()],
		};
	}

	function broadcastBoard() {
		broadcast({ type: "board", board: boardSnapshot() });
	}

	function broadcastTask(task) {
		broadcast({ type: "task_progress", task: taskSnapshot(task) });
	}

	function resolveCwd(input) {
		const raw =
			typeof input === "string" && input.trim()
				? input.trim()
				: getDefaultCwd() || process.cwd();
		const cwd = resolve(process.cwd(), raw);
		try {
			if (statSync(cwd).isDirectory()) return cwd;
		} catch {
			// fall through to error
		}
		throw new Error(`cwd 不是有效目录：${cwd}`);
	}

	function scheduleProgress(task) {
		const run = activeRuns.get(task.id);
		if (!run || run.progressTimer) return;
		run.progressTimer = setTimeout(() => {
			run.progressTimer = null;
			if (activeRuns.get(task.id) === run) broadcastTask(task);
		}, 200);
	}

	function clearRunTimers(run) {
		if (run.progressTimer) {
			clearTimeout(run.progressTimer);
			run.progressTimer = null;
		}
	}

	function handleUpdate(task, run, update) {
		if (!update || typeof update !== "object") return;
		if (update.type === "text") {
			task.progressText = (task.progressText ?? "") + update.text;
			scheduleProgress(task);
			return;
		}
		if (update.type === "tool") {
			const tool = update.tool;
			if (!tool) return;
			const previous = run.toolStatuses.get(tool.id);
			if (previous === tool.status) return;
			run.toolStatuses.set(tool.id, tool.status);
			pushTimeline(task, "tool", `工具 ${tool.title}：${tool.status}`);
			saveState();
			broadcastBoard();
			return;
		}
		if (update.type === "permission") {
			const outcome = update.response?.outcome?.outcome ?? "unknown";
			const optionId = update.response?.outcome?.optionId ?? "";
			pushTimeline(
				task,
				"permission",
				`权限请求：${update.policy} → ${outcome}${optionId ? `（${optionId}）` : ""}`,
			);
			saveState();
			broadcastBoard();
			return;
		}
		if (update.type === "usage") {
			task.usage = update.usage;
		}
	}

	function startTask(task) {
		const controller = new AbortController();
		const run = {
			controller,
			worker: null,
			cancelRequested: false,
			toolStatuses: new Map(),
			progressTimer: null,
		};
		activeRuns.set(task.id, run);

		task.status = "in_progress";
		task.startedAt = nowIso();
		delete task.finishedAt;
		delete task.error;
		task.progressText = "";
		task.attempts = (task.attempts ?? 0) + 1;
		pushTimeline(
			task,
			"dispatched",
			`开始执行（第 ${task.attempts} 次${task.resumeSessionId ? `，续接会话 ${task.resumeSessionId.slice(0, 8)}` : ""}）`,
		);
		saveState();
		broadcastBoard();

		const worker = new AcpWorker({
			id: `board-${task.id}`,
			command: stepBin,
			args: stepArgs,
			cwd: task.cwd,
			env,
			log: (line) => log(`[board ${task.id}] ${line}`),
		});
		run.worker = worker;

		const runTask = {
			id: task.id,
			prompt: task.prompt,
			cwd: task.cwd,
			timeoutMs: task.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			permission: task.permission ?? "allow",
			...(task.model !== undefined ? { model: task.model } : {}),
			...(task.thinking !== undefined ? { thinking: task.thinking } : {}),
			...(task.resumeSessionId ? { resumeSessionId: task.resumeSessionId } : {}),
		};

		worker
			.runTask(runTask, {
				signal: controller.signal,
				onUpdate: (update) => handleUpdate(task, run, update),
			})
			.then((result) => {
				if (activeRuns.get(task.id) !== run) return;
				const durationMs = task.startedAt ? Date.now() - Date.parse(task.startedAt) : null;
				task.status = "review";
				task.sessionId = result.sessionId ?? task.resumeSessionId ?? task.sessionId;
				task.result = {
					text: result.text ?? "",
					thought: result.thought ?? "",
					tools: result.tools ?? [],
					usage: result.usage ?? null,
					stopReason: result.stopReason ?? "end_turn",
					durationMs,
					...(task.sessionId ? { sessionId: task.sessionId } : {}),
				};
				task.progressText = "";
				task.finishedAt = nowIso();
				delete task.error;
				pushTimeline(
					task,
					"completed",
					`执行完成，进入审核${durationMs != null ? `（${formatDuration(durationMs)}）` : ""}`,
				);
			})
			.catch((error) => {
				if (activeRuns.get(task.id) !== run) return;
				const message = error instanceof Error ? error.message : String(error);
				task.progressText = "";
				task.finishedAt = nowIso();
				if (run.cancelRequested) {
					task.status = "blocked";
					task.error = "已取消";
					pushTimeline(task, "cancelled", "任务已取消");
				} else {
					task.status = "blocked";
					task.error = message;
					pushTimeline(task, "failed", `执行失败：${message}`);
				}
			})
			.finally(async () => {
				clearRunTimers(run);
				if (activeRuns.get(task.id) === run) activeRuns.delete(task.id);
				try {
					await worker.dispose();
				} catch {
					// ignore dispose errors
				}
				saveState();
				broadcastBoard();
				pump();
			});
	}

	function pump() {
		if (!state.settings.autoDispatch) return;
		while (activeRuns.size < state.settings.maxConcurrent) {
			const next = state.tasks.find((task) => task.status === "todo" && !activeRuns.has(task.id));
			if (!next) break;
			startTask(next);
		}
	}

	function createTask(input) {
		const prompt = typeof input?.prompt === "string" ? input.prompt : "";
		if (!prompt.trim()) throw new Error("prompt 不能为空");
		const title =
			typeof input?.title === "string" && input.title.trim()
				? input.title.trim()
				: prompt.trim().slice(0, 60);
		const status =
			typeof input?.status === "string" && STATUSES.includes(input.status)
				? input.status
				: "planning";
		const task = {
			id: `task-${state.nextId++}`,
			title,
			prompt,
			cwd: resolveCwd(input?.cwd),
			status,
			createdAt: nowIso(),
			updatedAt: nowIso(),
			attempts: 0,
			timeline: [],
		};
		if (input?.model !== undefined && String(input.model).trim()) task.model = String(input.model).trim();
		if (input?.thinking !== undefined && String(input.thinking).trim()) {
			task.thinking = String(input.thinking).trim();
		}
		if (input?.timeoutMs !== undefined) task.timeoutMs = parseTimeout(input.timeoutMs);
		if (input?.permission === "allow" || input?.permission === "reject") {
			task.permission = input.permission;
		}
		if (input?.sourceSessionId !== undefined && String(input.sourceSessionId).trim()) {
			task.sourceSessionId = String(input.sourceSessionId).trim();
		}
		if (input?.resumeSessionId !== undefined && String(input.resumeSessionId).trim()) {
			task.resumeSessionId = String(input.resumeSessionId).trim();
		}
		pushTimeline(task, "created", "创建任务");
		if (task.sourceSessionId) {
			pushTimeline(task, "imported", `导入自历史会话：${task.sourceSessionId}`);
		}
		if (task.resumeSessionId) {
			pushTimeline(task, "resume", `续接历史会话：${task.resumeSessionId}`);
		}
		if (status !== "planning") {
			pushTimeline(task, "status", `状态：${STATUS_LABELS[status]}`);
		}
		state.tasks.push(task);
		saveState();
		broadcastBoard();
		pump();
		return taskSnapshot(task);
	}

	function updateTask(id, patch) {
		const task = state.tasks.find((item) => item.id === id);
		if (!task) throw new Error("任务不存在");
		if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
			throw new Error("无效的任务更新");
		}
		const active = activeRuns.has(id);
		const editable = ["title", "prompt", "cwd", "model", "thinking", "timeoutMs", "permission"];
		if (active && (patch.status !== undefined || editable.some((key) => patch[key] !== undefined))) {
			throw new Error("任务运行中，请先取消执行");
		}

		if (patch.status !== undefined) {
			if (!STATUSES.includes(patch.status)) throw new Error(`未知状态：${patch.status}`);
			if (patch.status === "in_progress") {
				throw new Error("请使用“立即执行”或移到待办由调度器执行");
			}
			if (patch.status !== task.status) {
				const previous = task.status;
				task.status = patch.status;
				pushTimeline(
					task,
					"status",
					`状态：${STATUS_LABELS[previous]} → ${STATUS_LABELS[patch.status]}`,
				);
				if (patch.status === "todo") {
					delete task.error;
					task.progressText = "";
					delete task.finishedAt;
				}
				if (patch.status === "done" || patch.status === "archived") {
					task.finishedAt = nowIso();
				}
			}
		}

		if (patch.title !== undefined) {
			const title = String(patch.title).trim();
			if (!title) throw new Error("标题不能为空");
			task.title = title;
		}
		if (patch.prompt !== undefined) {
			if (typeof patch.prompt !== "string" || !patch.prompt.trim()) {
				throw new Error("prompt 不能为空");
			}
			task.prompt = patch.prompt;
		}
		if (patch.cwd !== undefined) task.cwd = resolveCwd(patch.cwd);
		if (patch.model !== undefined) {
			if (patch.model === null || String(patch.model).trim() === "") delete task.model;
			else task.model = String(patch.model).trim();
		}
		if (patch.thinking !== undefined) {
			if (patch.thinking === null || String(patch.thinking).trim() === "") delete task.thinking;
			else task.thinking = String(patch.thinking).trim();
		}
		if (patch.timeoutMs !== undefined) task.timeoutMs = parseTimeout(patch.timeoutMs);
		if (patch.permission !== undefined) {
			if (patch.permission !== "allow" && patch.permission !== "reject") {
				throw new Error("permission 必须是 allow 或 reject");
			}
			task.permission = patch.permission;
		}

		touch(task);
		saveState();
		broadcastBoard();
		if (task.status === "todo") pump();
		return taskSnapshot(task);
	}

	function startTaskById(id) {
		const task = state.tasks.find((item) => item.id === id);
		if (!task) throw new Error("任务不存在");
		if (activeRuns.has(id)) throw new Error("任务已在运行");
		if (task.status === "archived") throw new Error("已归档任务不能执行");
		startTask(task);
		return taskSnapshot(task);
	}

	function cancelTask(id) {
		const task = state.tasks.find((item) => item.id === id);
		if (!task) throw new Error("任务不存在");
		const run = activeRuns.get(id);
		if (!run) throw new Error("任务未在运行");
		run.cancelRequested = true;
		run.controller.abort(new Error("cancelled by user"));
		return { ok: true };
	}

	function deleteTask(id) {
		const index = state.tasks.findIndex((item) => item.id === id);
		if (index < 0) throw new Error("任务不存在");
		if (activeRuns.has(id)) throw new Error("任务运行中，请先取消执行");
		state.tasks.splice(index, 1);
		saveState();
		broadcastBoard();
		return { ok: true };
	}

	function updateSettings(patch) {
		if (!patch || typeof patch !== "object") throw new Error("无效的设置");
		if (patch.maxConcurrent !== undefined) {
			const number = Number(patch.maxConcurrent);
			if (!Number.isInteger(number) || number < 1 || number > 8) {
				throw new Error("maxConcurrent 必须是 1-8 的整数");
			}
			state.settings.maxConcurrent = number;
		}
		if (patch.autoDispatch !== undefined) {
			state.settings.autoDispatch = Boolean(patch.autoDispatch);
		}
		saveState();
		broadcastBoard();
		pump();
		return { ...state.settings };
	}

	async function shutdown() {
		const runs = [...activeRuns.values()];
		for (const run of runs) {
			run.cancelRequested = true;
			clearRunTimers(run);
			try {
				run.controller.abort(new Error("panel shutdown"));
			} catch {
				// ignore
			}
		}
		await Promise.all(
			runs.map(async (run) => {
				try {
					await run.worker?.dispose();
				} catch {
					// ignore
				}
			}),
		);
		activeRuns.clear();
		saveState();
	}

	pump();

	return {
		getState: boardSnapshot,
		createTask,
		updateTask,
		startTaskById,
		cancelTask,
		deleteTask,
		updateSettings,
		shutdown,
	};
}
