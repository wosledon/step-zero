import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

export function parseDuration(value, label = "duration") {
	if (typeof value === "number" && Number.isFinite(value)) {
		return Math.max(0, Math.trunc(value));
	}
	if (typeof value !== "string") {
		throw new Error(`${label} must be a number of milliseconds or a duration like 30s / 10m`);
	}
	const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(value);
	if (!match) {
		throw new Error(`invalid ${label}: ${JSON.stringify(value)} (use e.g. 5000, 30s, 10m, 1h)`);
	}
	const amount = Number(match[1]);
	const unit = (match[2] ?? "ms").toLowerCase();
	const multiplier = { ms: 1, s: 1000, m: 60000, h: 3600000 }[unit];
	return Math.round(amount * multiplier);
}

function parseInteger(value, label) {
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isInteger(number) || number < 0) {
		throw new Error(`${label} must be a non-negative integer`);
	}
	return number;
}

function normalizeTask(raw, index, defaultCwd) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`task #${index + 1} must be an object`);
	}
	if (typeof raw.prompt !== "string" || raw.prompt.trim().length === 0) {
		throw new Error(`task #${index + 1} is missing a non-empty "prompt"`);
	}
	const id = raw.id === undefined ? `task-${index + 1}` : String(raw.id).trim();
	if (!id) throw new Error(`task #${index + 1} has an empty id`);

	const rawCwd = raw.cwd === undefined ? defaultCwd : String(raw.cwd);
	const cwd = resolve(process.cwd(), rawCwd);
	let isDirectory = false;
	try {
		isDirectory = statSync(cwd).isDirectory();
	} catch {
		isDirectory = false;
	}
	if (!isDirectory) {
		throw new Error(`task ${id}: cwd is not a directory: ${cwd}`);
	}

	const task = { id, prompt: raw.prompt, cwd };
	if (raw.model !== undefined) task.model = String(raw.model);
	if (raw.thinking !== undefined) task.thinking = String(raw.thinking);
	if (raw.permission !== undefined) {
		if (raw.permission !== "allow" && raw.permission !== "reject") {
			throw new Error(`task ${id}: permission must be "allow" or "reject"`);
		}
		task.permission = raw.permission;
	}
	if (raw.retries !== undefined) {
		task.retries = parseInteger(raw.retries, `task ${id}: retries`);
	}
	if (raw.timeoutMs !== undefined) {
		task.timeoutMs = parseDuration(raw.timeoutMs, `task ${id}: timeoutMs`);
	} else if (raw.timeout !== undefined) {
		task.timeoutMs = parseDuration(raw.timeout, `task ${id}: timeout`);
	}
	return task;
}

export function loadTasks({ taskTexts = [], tasksFile, defaultCwd = process.cwd() }) {
	const rawTasks = [];

	if (tasksFile !== undefined) {
		const text =
			tasksFile === "-"
				? readFileSync(0, "utf8")
				: readFileSync(resolve(process.cwd(), tasksFile), "utf8");
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new Error(`failed to parse tasks file ${tasksFile}: ${error.message}`);
		}
		if (Array.isArray(parsed)) {
			rawTasks.push(...parsed);
		} else if (parsed && Array.isArray(parsed.tasks)) {
			rawTasks.push(...parsed.tasks);
		} else {
			throw new Error(`tasks file ${tasksFile} must be a JSON array or an object with a "tasks" array`);
		}
	}

	for (const text of taskTexts) {
		rawTasks.push({ prompt: text });
	}

	if (rawTasks.length === 0) {
		throw new Error("no tasks provided (use --task <text> or --tasks-file <path>)");
	}

	const tasks = rawTasks.map((raw, index) => normalizeTask(raw, index, defaultCwd));
	const seen = new Set();
	for (const task of tasks) {
		if (seen.has(task.id)) throw new Error(`duplicate task id: ${task.id}`);
		seen.add(task.id);
	}
	return tasks;
}
