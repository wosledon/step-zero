/**
 * Minimal ACP (Agent Client Protocol) v1 client over stdio.
 *
 * Framing is strict JSONL with LF only (tolerating a trailing CR), matching
 * Step Code's ACP mode. The client advertises no optional capabilities and
 * handles agent -> client permission requests through per-session handlers.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";

export class AcpError extends Error {
	constructor(message, { code, data, method } = {}) {
		super(message);
		this.name = "AcpError";
		this.code = code;
		this.data = data;
		this.method = method;
	}
}

export class AcpTimeoutError extends Error {
	constructor(timeoutMs, method) {
		super(`${method} timed out after ${timeoutMs}ms`);
		this.name = "AcpTimeoutError";
		this.timeoutMs = timeoutMs;
		this.method = method;
	}
}

export class AcpProcessError extends Error {
	constructor(message) {
		super(message);
		this.name = "AcpProcessError";
	}
}

export class AcpAbortError extends Error {
	constructor(message = "Aborted") {
		super(message);
		this.name = "AbortError";
	}
}

export class AcpClient extends EventEmitter {
	constructor({ command, args = [], cwd = process.cwd(), env = process.env, log = () => {} }) {
		super();
		this.command = command;
		this.args = args;
		this.cwd = cwd;
		this.log = log;
		this.pending = new Map();
		this.sessionHandlers = new Map();
		this.nextId = 1;
		this.buffer = "";
		this.decoder = new StringDecoder("utf8");
		this.exited = false;
		this.exitInfo = null;
		this.stderrTail = "";

		this.child = spawn(command, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		this.child.stdout?.on("data", (chunk) => this.consume(chunk));
		this.child.stderr?.on("data", (chunk) => this.consumeStderr(chunk));
		this.child.on("error", (error) => {
			this.log(`agent spawn error: ${error.message}`);
			this.handleExit(null, null, new AcpProcessError(`Failed to start ACP agent: ${error.message}`));
		});
		this.child.on("exit", (code, signal) => {
			this.handleExit(code, signal, null);
		});
	}

	get pid() {
		return this.child.pid;
	}

	get alive() {
		return !this.exited && this.child.exitCode === null;
	}

	consumeStderr(chunk) {
		const text = chunk.toString();
		this.stderrTail = (this.stderrTail + text).slice(-4000);
		for (const line of text.split(/\r?\n/)) {
			if (line.trim()) this.log(`[agent stderr] ${line}`);
		}
	}

	consume(chunk) {
		this.buffer += this.decoder.write(chunk);
		let index = this.buffer.indexOf("\n");
		while (index >= 0) {
			const line = this.buffer.slice(0, index);
			this.buffer = this.buffer.slice(index + 1);
			this.handleLine(line.endsWith("\r") ? line.slice(0, -1) : line);
			index = this.buffer.indexOf("\n");
		}
	}

	handleLine(line) {
		if (!line.trim()) return;
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			this.log(`non-JSON stdout: ${line.slice(0, 300)}`);
			return;
		}

		if (message.method !== undefined) {
			if (message.id !== undefined) {
				void this.handleRequest(message);
			} else {
				this.handleNotification(message);
			}
			return;
		}

		if (message.id !== undefined) {
			const key = String(message.id);
			const pending = this.pending.get(key);
			if (!pending) return;
			this.pending.delete(key);
			pending.cleanup();
			if (message.error) {
				pending.reject(
					new AcpError(message.error.message ?? "ACP request failed", {
						code: message.error.code,
						data: message.error.data,
						method: pending.method,
					}),
				);
			} else {
				pending.resolve(message.result ?? {});
			}
		}
	}

	async handleRequest(message) {
		const { id, method, params } = message;
		try {
			let result;
			if (method === "session/request_permission") {
				const sessionId = params?.sessionId;
				const handler = this.sessionHandlers.get(sessionId)?.onPermission;
				if (handler) {
					result = await handler(params ?? {});
				} else {
					result = { outcome: { outcome: "cancelled" } };
				}
			} else {
				throw new AcpError(`Client method not supported: ${method}`, { code: -32601, method });
			}
			this.write({ jsonrpc: "2.0", id, result });
		} catch (error) {
			this.write({
				jsonrpc: "2.0",
				id,
				error: {
					code: error?.code ?? -32603,
					message: error instanceof Error ? error.message : String(error),
					...(error?.data !== undefined ? { data: error.data } : {}),
				},
			});
		}
	}

	handleNotification(message) {
		const { method, params } = message;
		if (method === "session/update") {
			const sessionId = params?.sessionId;
			const update = params?.update;
			this.emit("update", params);
			const handler = this.sessionHandlers.get(sessionId)?.onUpdate;
			if (handler && update) {
				try {
					handler(update);
				} catch (error) {
					this.log(`session update handler failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return;
		}
		this.emit("notification", message);
	}

	handleExit(code, signal, forcedError) {
		if (this.exited) return;
		this.exited = true;
		this.exitInfo = { code, signal };
		const detail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ");
		const error =
			forcedError ??
			new AcpProcessError(
				`ACP agent exited (code=${code ?? "null"}${signal ? `, signal=${signal}` : ""})${detail ? `: ${detail}` : ""}`,
			);
		for (const [key, pending] of this.pending) {
			this.pending.delete(key);
			pending.cleanup();
			pending.reject(error);
		}
		this.sessionHandlers.clear();
		this.emit("exit", { code, signal, error });
	}

	write(message) {
		if (this.exited || !this.child.stdin || this.child.stdin.destroyed) {
			throw new AcpProcessError("ACP agent stdin is closed");
		}
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	request(method, params, { timeoutMs = 0, signal } = {}) {
		if (this.exited) {
			return Promise.reject(new AcpProcessError("ACP agent is not running"));
		}
		if (signal?.aborted) {
			return Promise.reject(signal.reason instanceof Error ? signal.reason : new AcpAbortError());
		}

		const id = this.nextId;
		this.nextId += 1;
		const key = String(id);

		return new Promise((resolve, reject) => {
			let timer = null;
			let onAbort = null;

			const cleanup = () => {
				if (timer) clearTimeout(timer);
				if (signal && onAbort) signal.removeEventListener("abort", onAbort);
			};

			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					const pending = this.pending.get(key);
					if (!pending) return;
					this.pending.delete(key);
					cleanup();
					reject(new AcpTimeoutError(timeoutMs, method));
				}, timeoutMs);
			}

			if (signal) {
				onAbort = () => {
					const pending = this.pending.get(key);
					if (!pending) return;
					this.pending.delete(key);
					cleanup();
					reject(signal.reason instanceof Error ? signal.reason : new AcpAbortError());
				};
				signal.addEventListener("abort", onAbort, { once: true });
			}

			this.pending.set(key, { resolve, reject, method, cleanup });

			try {
				this.write({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				this.pending.delete(key);
				cleanup();
				reject(error);
			}
		});
	}

	notify(method, params) {
		if (this.exited) return;
		try {
			this.write({ jsonrpc: "2.0", method, params });
		} catch {
			// Notifications are best-effort.
		}
	}

	registerSession(sessionId, handlers) {
		this.sessionHandlers.set(sessionId, handlers);
	}

	unregisterSession(sessionId) {
		this.sessionHandlers.delete(sessionId);
	}

	async initialize({ timeoutMs = 30000, signal } = {}) {
		const result = await this.request(
			"initialize",
			{ protocolVersion: 1, clientCapabilities: {} },
			{ timeoutMs, signal },
		);
		this.agentInfo = result.agentInfo ?? null;
		this.agentCapabilities = result.agentCapabilities ?? {};
		return result;
	}

	newSession(cwd, { timeoutMs = 30000, signal } = {}) {
		return this.request("session/new", { cwd, mcpServers: [] }, { timeoutMs, signal });
	}

	resumeSession(sessionId, cwd, { timeoutMs = 30000, signal } = {}) {
		return this.request(
			"session/resume",
			{ sessionId, cwd, mcpServers: [] },
			{ timeoutMs, signal },
		);
	}

	setConfigOption(sessionId, configId, value, { timeoutMs = 30000, signal } = {}) {
		return this.request(
			"session/set_config_option",
			{ sessionId, configId, value },
			{ timeoutMs, signal },
		);
	}

	prompt(sessionId, text, { timeoutMs = 0, signal } = {}) {
		return this.request(
			"session/prompt",
			{ sessionId, prompt: [{ type: "text", text }] },
			{ timeoutMs, signal },
		);
	}

	cancel(sessionId) {
		this.notify("session/cancel", { sessionId });
	}

	closeSession(sessionId, { timeoutMs = 5000 } = {}) {
		return this.request("session/close", { sessionId }, { timeoutMs }).catch(() => {});
	}

	close() {
		if (this.exited) return Promise.resolve();
		return new Promise((resolve) => {
			let timer = null;
			const finish = () => {
				if (timer) clearTimeout(timer);
				this.off("exit", finish);
				resolve();
			};
			this.once("exit", finish);
			try {
				this.child.stdin?.end();
			} catch {
				// ignore
			}
			try {
				this.child.kill();
			} catch {
				// ignore
			}
			timer = setTimeout(() => {
				try {
					this.child.kill("SIGKILL");
				} catch {
					// ignore
				}
				finish();
			}, 1000);
			timer.unref?.();
		});
	}
}
