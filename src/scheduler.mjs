/**
 * Concurrency-limited task scheduler backed by reusable ACP worker processes.
 */
import { AcpAbortError } from "./acp-client.mjs";
import { AcpWorker } from "./worker.mjs";

export class Scheduler {
	constructor({
		tasks,
		concurrency = 2,
		retries = 0,
		retryDelayMs = 250,
		timeoutMs = 600000,
		agent,
		workerCwd = process.cwd(),
		permission = "allow",
		log = () => {},
		events = {},
	}) {
		this.concurrency = Math.max(1, Math.trunc(concurrency));
		this.retryDelayMs = Math.max(0, retryDelayMs);
		this.agent = agent;
		this.workerCwd = workerCwd;
		this.log = log;
		this.events = events;
		this.abortController = new AbortController();
		this.aborted = false;
		this.abortReason = null;
		this.resolved = false;
		this.queue = [];
		this.active = new Map();
		this.idleWorkers = [];
		this.allWorkers = new Set();
		this.retryWaiters = new Set();
		this.results = new Map();
		this.workerSeq = 0;
		this.entries = tasks.map((task) => ({
			task: {
				...task,
				retries: task.retries ?? retries,
				timeoutMs: task.timeoutMs ?? timeoutMs,
				permission: task.permission ?? permission,
			},
			attempts: 0,
			startedAt: null,
			finished: false,
			retryTimer: null,
		}));
		this.queue.push(...this.entries);
	}

	abort(reason = "Scheduler aborted") {
		if (this.aborted) return;
		this.aborted = true;
		this.abortReason = reason;
		for (const waiter of [...this.retryWaiters]) {
			if (waiter.retryTimer) clearTimeout(waiter.retryTimer);
			waiter.retryTimer = null;
			this.retryWaiters.delete(waiter);
			this.finish(waiter, "cancelled", { error: reason });
		}
		for (const entry of this.queue.splice(0)) {
			this.finish(entry, "cancelled", { error: reason });
		}
		this.abortController.abort(new AcpAbortError(reason));
		this.pump();
	}

	run() {
		if (this.entries.length === 0) {
			return Promise.resolve({
				ok: true,
				startedAt: new Date().toISOString(),
				durationMs: 0,
				total: 0,
				succeeded: 0,
				failed: 0,
				cancelled: 0,
				tasks: [],
			});
		}
		this.startedAt = Date.now();
		return new Promise((resolve) => {
			this.resolveRun = resolve;
			this.pump();
		});
	}

	takeWorker() {
		while (this.idleWorkers.length > 0) {
			const worker = this.idleWorkers.pop();
			if (worker?.usable) return worker;
			this.allWorkers.delete(worker);
		}
		this.workerSeq += 1;
		const worker = new AcpWorker({
			id: `worker-${this.workerSeq}`,
			command: this.agent.command,
			args: this.agent.args,
			cwd: this.workerCwd,
			env: this.agent.env,
			log: this.log,
		});
		this.allWorkers.add(worker);
		return worker;
	}

	pump() {
		if (this.aborted) {
			for (const entry of this.queue.splice(0)) {
				this.finish(entry, "cancelled", { error: this.abortReason });
			}
		}
		while (!this.aborted && this.active.size < this.concurrency && this.queue.length > 0) {
			const entry = this.queue.shift();
			const worker = this.takeWorker();
			this.active.set(worker, entry);
			void this.runEntry(worker, entry);
		}
		this.maybeFinish();
	}

	async runEntry(worker, entry) {
		const task = entry.task;
		entry.attempts += 1;
		if (entry.startedAt === null) entry.startedAt = Date.now();
		const maxAttempts = task.retries + 1;
		this.events.onTaskStart?.({
			task,
			attempt: entry.attempts,
			maxAttempts,
			workerId: worker.id,
		});

		try {
			const result = await worker.runTask(task, {
				signal: this.abortController.signal,
				onUpdate: (update) => {
					this.events.onTaskUpdate?.({ task, attempt: entry.attempts, update });
				},
			});
			this.finish(entry, "succeeded", result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (this.aborted || error?.name === "AbortError") {
				this.finish(entry, "cancelled", { error: this.abortReason ?? message });
			} else if (entry.attempts < maxAttempts) {
				this.events.onTaskRetry?.({
					task,
					attempt: entry.attempts,
					maxAttempts,
					error: message,
					delayMs: this.retryDelayMs,
				});
				this.scheduleRetry(entry);
			} else {
				this.finish(entry, "failed", { error: message });
			}
		} finally {
			this.active.delete(worker);
			if (worker.usable) this.idleWorkers.push(worker);
			else {
				this.allWorkers.delete(worker);
				await worker.dispose().catch(() => {});
			}
			this.pump();
		}
	}

	scheduleRetry(entry) {
		this.retryWaiters.add(entry);
		entry.retryTimer = setTimeout(() => {
			entry.retryTimer = null;
			this.retryWaiters.delete(entry);
			if (this.aborted) {
				this.finish(entry, "cancelled", { error: this.abortReason });
			} else {
				this.queue.push(entry);
			}
			this.pump();
		}, this.retryDelayMs);
	}

	finish(entry, status, data = {}) {
		if (entry.finished) return;
		entry.finished = true;
		const task = entry.task;
		const result = {
			id: task.id,
			prompt: task.prompt,
			cwd: task.cwd,
			...(task.model !== undefined ? { model: task.model } : {}),
			...(task.thinking !== undefined ? { thinking: task.thinking } : {}),
			status,
			attempts: entry.attempts,
			durationMs: entry.startedAt === null ? 0 : Date.now() - entry.startedAt,
			stopReason: data.stopReason ?? null,
			text: data.text ?? "",
			...(data.thought ? { thought: data.thought } : {}),
			...(data.tools?.length ? { tools: data.tools } : {}),
			...(data.usage ? { usage: data.usage } : {}),
			...(data.permissions?.length ? { permissions: data.permissions } : {}),
			...(data.plan ? { plan: data.plan } : {}),
			...(data.error ? { error: data.error } : {}),
		};
		this.results.set(task.id, result);
		this.events.onTaskFinish?.({ result });
	}

	maybeFinish() {
		if (this.resolved) return;
		if (this.active.size > 0 || this.queue.length > 0 || this.retryWaiters.size > 0) return;
		this.resolved = true;
		const workers = [...this.allWorkers];
		this.allWorkers.clear();
		this.idleWorkers = [];
		void Promise.all(workers.map((worker) => worker.dispose().catch(() => {}))).then(() => {
			const tasks = this.entries
				.map((entry) => this.results.get(entry.task.id))
				.filter((result) => result !== undefined);
			const succeeded = tasks.filter((task) => task.status === "succeeded").length;
			const failed = tasks.filter((task) => task.status === "failed").length;
			const cancelled = tasks.filter((task) => task.status === "cancelled").length;
			this.resolveRun({
				ok: failed === 0 && cancelled === 0,
				startedAt: new Date(this.startedAt).toISOString(),
				durationMs: Date.now() - this.startedAt,
				total: tasks.length,
				succeeded,
				failed,
				cancelled,
				tasks,
			});
		});
	}
}
