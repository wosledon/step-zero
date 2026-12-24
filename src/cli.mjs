#!/usr/bin/env node
/**
 * step-acp-scheduler — queue tasks and run them concurrently through ACP
 * agents such as `step --mode acp`.
 */
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Scheduler } from "./scheduler.mjs";
import { loadTasks, parseDuration } from "./tasks.mjs";

const VERSION = "0.1.0";

const HELP = `step-acp-scheduler ${VERSION}

用法:
  step-acp-scheduler --task "<prompt>" [选项]
  step-acp-scheduler --tasks-file tasks.json [选项]

任务来源:
  --task <text>          添加一个任务（可重复）
  --tasks-file <path>    任务 JSON 文件：数组或 { "tasks": [...] }；"-" 表示 stdin
                         任务字段: id?, prompt, cwd?, model?, thinking?, permission?, retries?, timeoutMs?

调度选项:
  --concurrency <n>      最大并发任务数（默认 2）
  --retries <n>          每个任务失败后的重试次数（默认 0）
  --retry-delay <dur>    重试间隔，如 250ms / 2s（默认 250ms）
  --timeout <dur>        单次尝试超时，如 30s / 10m（默认 10m）
  --permission <mode>    session/request_permission 应答策略: allow | reject（默认 allow）
  --cwd <dir>            默认任务工作目录（默认当前目录）
  --persist-sessions     不向 step 传 --no-session（默认任务会话不落盘）

ACP Agent:
  --step-bin <path>      Step Code CLI 路径（默认 $STEPCODE_BIN 或 ~/.stepcode/bin/step）
  --agent <command>      自定义 ACP agent 可执行文件（替代 step，不自动追加 --mode acp）
  --agent-arg <arg>      追加给 agent 的参数（可重复）

输出:
  --json                 将完整 JSON 汇总输出到 stdout
  --report <path>        将完整 JSON 汇总写入文件
  --verbose              在 stderr 输出文本/思考流与工具详情
  --quiet                隐藏任务进度，仅保留错误与最终汇总
  -h, --help             显示帮助
  -v, --version          显示版本

退出码: 0 全部成功；1 有任务失败；2 参数/任务错误；130 被中断
`;

class UsageError extends Error {}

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

function parseInteger(value, label, { min = 0 } = {}) {
	const number = Number(value);
	if (!Number.isInteger(number) || number < min) {
		throw new UsageError(`${label} must be an integer >= ${min}`);
	}
	return number;
}

function expandArgv(argv) {
	const expanded = [];
	for (const arg of argv) {
		const match = /^(--[a-z-]+)=(.*)$/s.exec(arg);
		if (match) expanded.push(match[1], match[2]);
		else expanded.push(arg);
	}
	return expanded;
}

function parseArgs(argv) {
	const options = {
		taskTexts: [],
		agentArgs: [],
		concurrency: 2,
		retries: 0,
		retryDelayMs: 250,
		timeoutMs: 600000,
		permission: "allow",
		cwd: process.cwd(),
		json: false,
		verbose: false,
		quiet: false,
		persistSessions: false,
	};
	const args = expandArgv(argv);

	const takeValue = (index, name) => {
		if (index + 1 >= args.length) throw new UsageError(`missing value for ${name}`);
		return args[index + 1];
	};

	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		switch (arg) {
			case "--task":
				options.taskTexts.push(takeValue(i, arg));
				i += 1;
				break;
			case "--tasks-file":
				options.tasksFile = takeValue(i, arg);
				i += 1;
				break;
			case "--cwd":
				options.cwd = resolve(process.cwd(), takeValue(i, arg));
				i += 1;
				break;
			case "--concurrency":
				options.concurrency = parseInteger(takeValue(i, arg), "--concurrency", { min: 1 });
				i += 1;
				break;
			case "--retries":
				options.retries = parseInteger(takeValue(i, arg), "--retries");
				i += 1;
				break;
			case "--retry-delay":
				options.retryDelayMs = parseDuration(takeValue(i, arg), "--retry-delay");
				i += 1;
				break;
			case "--timeout":
				options.timeoutMs = parseDuration(takeValue(i, arg), "--timeout");
				i += 1;
				break;
			case "--step-bin":
				options.stepBin = takeValue(i, arg);
				i += 1;
				break;
			case "--agent":
				options.agent = takeValue(i, arg);
				i += 1;
				break;
			case "--agent-arg":
				options.agentArgs.push(takeValue(i, arg));
				i += 1;
				break;
			case "--permission": {
				const value = takeValue(i, arg);
				if (value !== "allow" && value !== "reject") {
					throw new UsageError('--permission must be "allow" or "reject"');
				}
				options.permission = value;
				i += 1;
				break;
			}
			case "--persist-sessions":
				options.persistSessions = true;
				break;
			case "--json":
				options.json = true;
				break;
			case "--report":
				options.report = takeValue(i, arg);
				i += 1;
				break;
			case "--verbose":
				options.verbose = true;
				break;
			case "--quiet":
				options.quiet = true;
				break;
			case "--help":
			case "-h":
				options.help = true;
				break;
			case "--version":
			case "-v":
				options.version = true;
				break;
			default:
				throw new UsageError(`unknown argument: ${arg}`);
		}
	}

	if (options.help || options.version) return options;
	if (options.stepBin !== undefined && options.agent !== undefined) {
		throw new UsageError("use either --step-bin or --agent, not both");
	}
	return options;
}

function formatDuration(ms) {
	if (ms < 1000) return `${ms}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60000);
	const seconds = Math.round((ms % 60000) / 1000);
	return `${minutes}m${seconds}s`;
}

function formatAttempts(attempts) {
	return `${attempts} attempt${attempts === 1 ? "" : "s"}`;
}

function printHumanSummary(summary) {
	const parts = [`${summary.succeeded} succeeded`, `${summary.failed} failed`];
	if (summary.cancelled > 0) parts.push(`${summary.cancelled} cancelled`);
	process.stdout.write(
		`Summary: ${summary.total} task${summary.total === 1 ? "" : "s"} — ${parts.join(", ")} in ${formatDuration(summary.durationMs)}\n`,
	);
	for (const task of summary.tasks) {
		const marker = task.status === "succeeded" ? "ok" : task.status;
		const meta = `${formatAttempts(task.attempts)}, ${formatDuration(task.durationMs)}`;
		process.stdout.write(`[${marker}] ${task.id} (${meta})\n`);
		if (task.error) process.stdout.write(`  error: ${task.error}\n`);
		if (task.text) {
			const limit = 4000;
			const text = task.text.length > limit ? `${task.text.slice(0, limit)}\n… (${task.text.length - limit} more chars)` : task.text;
			for (const line of text.split(/\r?\n/)) process.stdout.write(`  ${line}\n`);
		}
	}
}

async function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		if (error instanceof UsageError) {
			process.stderr.write(`error: ${error.message}\n\n${HELP}`);
			return 2;
		}
		throw error;
	}

	if (options.help) {
		process.stdout.write(HELP);
		return 0;
	}
	if (options.version) {
		process.stdout.write(`${VERSION}\n`);
		return 0;
	}

	let tasks;
	try {
		tasks = loadTasks({
			taskTexts: options.taskTexts,
			tasksFile: options.tasksFile,
			defaultCwd: options.cwd,
		});
	} catch (error) {
		process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}

	const command = options.agent ?? options.stepBin ?? defaultStepBin();
	const args =
		options.agent !== undefined
			? [...options.agentArgs]
			: [
					"--mode",
					"acp",
					...(options.persistSessions ? [] : ["--no-session"]),
					...options.agentArgs,
				];

	const log = (line) => {
		if (!options.quiet) process.stderr.write(`${line}\n`);
	};
	const toolStatuses = new Map();

	const scheduler = new Scheduler({
		tasks,
		concurrency: options.concurrency,
		retries: options.retries,
		retryDelayMs: options.retryDelayMs,
		timeoutMs: options.timeoutMs,
		permission: options.permission,
		workerCwd: options.cwd,
		agent: { command, args, env: process.env },
		log: (line) => {
			if (options.verbose) process.stderr.write(`${line}\n`);
		},
		events: {
			onTaskStart: ({ task, attempt, maxAttempts }) => {
				log(`[${task.id}] start attempt ${attempt}/${maxAttempts} (${task.cwd})`);
			},
			onTaskUpdate: ({ task, update }) => {
				if (update.type === "tool") {
					const key = `${task.id}:${update.tool.id}`;
					const previous = toolStatuses.get(key);
					if (previous === update.tool.status) return;
					toolStatuses.set(key, update.tool.status);
					log(`[${task.id}] tool ${update.tool.status}: ${update.tool.title}`);
					if (options.verbose && update.tool.rawInput !== undefined) {
						process.stderr.write(`[${task.id}] tool input: ${JSON.stringify(update.tool.rawInput)}\n`);
					}
				} else if (update.type === "permission") {
					const outcome = update.response?.outcome?.outcome ?? "unknown";
					const optionId = update.response?.outcome?.optionId ?? "";
					log(
						`[${task.id}] permission (${update.policy}) -> ${outcome}${optionId ? `:${optionId}` : ""}`,
					);
				} else if (options.verbose && update.type === "text") {
					process.stderr.write(`[${task.id}] text: ${JSON.stringify(update.text)}\n`);
				} else if (options.verbose && update.type === "thought") {
					process.stderr.write(`[${task.id}] thought: ${JSON.stringify(update.text)}\n`);
				}
			},
			onTaskRetry: ({ task, attempt, maxAttempts, error, delayMs }) => {
				log(`[${task.id}] attempt ${attempt}/${maxAttempts} failed: ${error}; retrying in ${delayMs}ms`);
			},
			onTaskFinish: ({ result }) => {
				if (result.status === "succeeded") {
					log(`[${result.id}] succeeded in ${formatDuration(result.durationMs)}`);
				} else {
					process.stderr.write(
						`[${result.id}] ${result.status} after ${formatAttempts(result.attempts)}: ${result.error ?? result.status}\n`,
					);
				}
			},
		},
	});

	let interrupted = false;
	const onSignal = () => {
		if (interrupted) {
			process.exit(130);
		}
		interrupted = true;
		process.stderr.write("interrupted; cancelling active tasks...\n");
		scheduler.abort("interrupted");
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	let summary;
	try {
		summary = await scheduler.run();
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}

	if (options.report) {
		writeFileSync(resolve(process.cwd(), options.report), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
	}
	if (options.json) {
		process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
	} else {
		printHumanSummary(summary);
	}

	if (interrupted || summary.cancelled > 0) return 130;
	if (summary.failed > 0) return 1;
	return 0;
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error) => {
		process.stderr.write(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
		process.exitCode = 2;
	});
