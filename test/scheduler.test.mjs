import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Scheduler } from "../src/scheduler.mjs";

const fakeAgentPath = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

function makeEnv(t) {
	const root = mkdtempSync(join(tmpdir(), "acp-sched-test-"));
	const cwd = join(root, "work");
	const stateDir = join(root, "state");
	const tracePath = join(root, "trace.jsonl");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return {
		root,
		cwd,
		tracePath,
		stateDir,
		agent: {
			command: process.execPath,
			args: [fakeAgentPath],
			env: {
				...process.env,
				FAKE_ACP_STATE_DIR: stateDir,
				FAKE_ACP_TRACE: tracePath,
			},
		},
	};
}

function runScheduler(env, tasks, options = {}) {
	return new Scheduler({
		tasks,
		concurrency: 2,
		timeoutMs: 10000,
		retryDelayMs: 0,
		workerCwd: env.cwd,
		agent: env.agent,
		...options,
	}).run();
}

test("runs tasks concurrently up to the configured limit", async (t) => {
	const env = makeEnv(t);
	const tasks = [1, 2, 3, 4].map((index) => ({
		id: `job-${index}`,
		prompt: `[delay:150] concurrency-job-${index}`,
		cwd: env.cwd,
	}));

	const summary = await runScheduler(env, tasks, { concurrency: 2 });

	assert.equal(summary.ok, true);
	assert.equal(summary.total, 4);
	assert.equal(summary.succeeded, 4);
	for (const task of summary.tasks) {
		assert.equal(task.status, "succeeded");
		assert.match(task.text, /^echo:\[delay:150\] concurrency-job-\d/);
	}

	const events = readFileSync(env.tracePath, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const active = new Set();
	let maxConcurrent = 0;
	for (const event of events) {
		if (event.kind === "start") active.add(event.text);
		else active.delete(event.text);
		maxConcurrent = Math.max(maxConcurrent, active.size);
	}
	assert.equal(maxConcurrent, 2);
});

test("applies model and thinking config options per session", async (t) => {
	const env = makeEnv(t);
	const summary = await runScheduler(env, [
		{
			id: "config-task",
			prompt: "config-check",
			cwd: env.cwd,
			model: "step/step-5",
			thinking: "low",
		},
	]);

	assert.equal(summary.ok, true);
	const task = summary.tasks[0];
	assert.match(task.text, /model=\["step","step-5"\]/);
	assert.match(task.text, /thinking=low/);
	assert.equal(task.model, "step/step-5");
	assert.equal(task.thinking, "low");
});

test("retries a failed attempt and succeeds", async (t) => {
	const env = makeEnv(t);
	const summary = await runScheduler(
		env,
		[{ id: "retry-task", prompt: "[fail-once] retry-token", cwd: env.cwd }],
		{ retries: 1 },
	);

	assert.equal(summary.ok, true);
	const task = summary.tasks[0];
	assert.equal(task.status, "succeeded");
	assert.equal(task.attempts, 2);
	assert.equal(task.text, "recovered");
});

test("fails a task when the attempt times out", async (t) => {
	const env = makeEnv(t);
	const started = Date.now();
	const summary = await runScheduler(
		env,
		[{ id: "timeout-task", prompt: "[hang] timeout-token", cwd: env.cwd }],
		{ timeoutMs: 300 },
	);

	assert.equal(summary.ok, false);
	assert.equal(summary.failed, 1);
	const task = summary.tasks[0];
	assert.equal(task.status, "failed");
	assert.match(task.error, /timed out/);
	assert.ok(Date.now() - started < 5000, "timeout should settle promptly");
});

test("answers session/request_permission according to task policy", async (t) => {
	const env = makeEnv(t);
	const summary = await runScheduler(
		env,
		[
			{ id: "allow-task", prompt: "[permission] allow-case", cwd: env.cwd, permission: "allow" },
			{ id: "reject-task", prompt: "[permission] reject-case", cwd: env.cwd, permission: "reject" },
		],
		{ concurrency: 2 },
	);

	assert.equal(summary.ok, true);
	const allow = summary.tasks.find((task) => task.id === "allow-task");
	const reject = summary.tasks.find((task) => task.id === "reject-task");
	assert.equal(allow.text, "allowed");
	assert.equal(reject.text, "rejected");
	assert.equal(allow.permissions[0].policy, "allow");
	assert.equal(allow.permissions[0].response.outcome.optionId, "allow-1");
	assert.equal(reject.permissions[0].policy, "reject");
	assert.equal(reject.permissions[0].response.outcome.optionId, "reject-1");
});

test("abort cancels the active task and queued tasks", async (t) => {
	const env = makeEnv(t);
	const scheduler = new Scheduler({
		tasks: [
			{ id: "active-task", prompt: "[delay:3000] active", cwd: env.cwd },
			{ id: "queued-task", prompt: "[delay:3000] queued", cwd: env.cwd },
		],
		concurrency: 1,
		timeoutMs: 10000,
		workerCwd: env.cwd,
		agent: env.agent,
	});
	const running = scheduler.run();
	setTimeout(() => scheduler.abort("test abort"), 250);
	const summary = await running;

	assert.equal(summary.ok, false);
	assert.equal(summary.cancelled, 2);
	for (const task of summary.tasks) {
		assert.equal(task.status, "cancelled");
		assert.equal(task.error, "test abort");
	}
	assert.ok(summary.durationMs < 2500, "abort should not wait for the full delay");
});

test("CLI writes a JSON summary and exits non-zero when a task fails", async (t) => {
	const env = makeEnv(t);
	const tasksFile = join(env.root, "tasks.json");
	writeFileSync(
		tasksFile,
		JSON.stringify({
			tasks: [
				{ id: "cli-ok", prompt: "cli success", cwd: env.cwd },
				{ id: "cli-fail", prompt: "[fail-once] cli failure", cwd: env.cwd },
			],
		}),
		"utf8",
	);

	const result = spawnSync(
		process.execPath,
		[
			cliPath,
			"--tasks-file",
			tasksFile,
			"--agent",
			process.execPath,
			"--agent-arg",
			fakeAgentPath,
			"--json",
			"--concurrency",
			"2",
			"--retry-delay",
			"0",
		],
		{
			env: {
				...process.env,
				FAKE_ACP_STATE_DIR: env.stateDir,
				FAKE_ACP_TRACE: env.tracePath,
			},
			encoding: "utf8",
			timeout: 20000,
		},
	);

	assert.equal(result.status, 1, result.stderr);
	const summary = JSON.parse(result.stdout);
	assert.equal(summary.total, 2);
	assert.equal(summary.succeeded, 1);
	assert.equal(summary.failed, 1);
	assert.equal(summary.tasks.find((task) => task.id === "cli-ok").status, "succeeded");
	assert.equal(summary.tasks.find((task) => task.id === "cli-fail").status, "failed");
});
