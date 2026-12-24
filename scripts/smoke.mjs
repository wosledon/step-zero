#!/usr/bin/env node
/**
 * Real smoke test: drive `step --mode acp` through the scheduler CLI.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), "step-acp-smoke-"));

try {
	const result = spawnSync(
		process.execPath,
		[
			cliPath,
			"--task",
			"Reply with exactly OK",
			"--cwd",
			cwd,
			"--json",
			"--concurrency",
			"1",
			"--timeout",
			"120s",
		],
		{ encoding: "utf8", timeout: 180000 },
	);

	if (result.error) throw result.error;
	if (result.status !== 0) {
		process.stderr.write(`smoke failed (exit ${result.status})\n`);
		if (result.stderr) process.stderr.write(result.stderr);
		if (result.stdout) process.stdout.write(result.stdout);
		process.exit(1);
	}

	const summary = JSON.parse(result.stdout);
	const task = summary.tasks?.[0];
	if (!task || task.status !== "succeeded") {
		process.stderr.write(`smoke failed: unexpected summary\n${result.stdout}\n`);
		process.exit(1);
	}
	if (!task.text.includes("OK")) {
		process.stderr.write(`smoke failed: expected "OK" in text, got: ${JSON.stringify(task.text)}\n`);
		process.exit(1);
	}

	process.stdout.write(
		`smoke ok: task ${task.id} succeeded in ${task.durationMs}ms, text=${JSON.stringify(task.text)}\n`,
	);
} finally {
	rmSync(cwd, { recursive: true, force: true });
}
