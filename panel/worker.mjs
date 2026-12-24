/**
 * A worker owns one ACP agent process and runs one task session at a time.
 */
import {
	AcpAbortError,
	AcpClient,
	AcpTimeoutError,
} from "./acp-client.mjs";

const SESSION_REQUEST_TIMEOUT_MS = 30000;

export function choosePermission(params, policy) {
	const options = Array.isArray(params?.options) ? params.options : [];
	if (options.length === 0) return { outcome: { outcome: "cancelled" } };
	const preferred =
		policy === "reject" ? ["reject_once", "reject_always"] : ["allow_once", "allow_always"];
	let pick = options.find((option) => preferred.includes(option.kind));
	if (!pick) pick = policy === "reject" ? options[options.length - 1] : options[0];
	if (!pick) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId: pick.optionId } };
}

function flattenOptions(option) {
	const out = [];
	for (const item of option?.options ?? []) {
		if (item && Array.isArray(item.options)) out.push(...item.options);
		else if (item) out.push(item);
	}
	return out;
}

export function matchConfigValue(option, input) {
	const raw = String(input).trim();
	for (const choice of flattenOptions(option)) {
		if (choice.value === raw || choice.name === raw) return choice.value;
		if (typeof choice.value === "string" && choice.value.startsWith("[")) {
			try {
				const parsed = JSON.parse(choice.value);
				if (Array.isArray(parsed) && parsed.join("/") === raw) return choice.value;
			} catch {
				// Not a provider/model array; compare literally below.
			}
		}
	}
	return raw;
}

function findConfigOption(configOptions, kind) {
	if (kind === "model") {
		return configOptions.find((option) => option.id === "model" || option.category === "model");
	}
	return configOptions.find(
		(option) =>
			option.id === "thinking_level" ||
			option.id === "thinkingLevel" ||
			option.category === "thought_level",
	);
}

async function applyConfigOptions(client, sessionId, configOptions, task, signal, timeoutMs) {
	const requestTimeout = Math.min(SESSION_REQUEST_TIMEOUT_MS, timeoutMs);
	if (task.model !== undefined) {
		const option = findConfigOption(configOptions, "model");
		if (!option) throw new Error("agent does not expose a model config option");
		const value = matchConfigValue(option, task.model);
		await client.setConfigOption(sessionId, option.id ?? "model", value, {
			timeoutMs: requestTimeout,
			signal,
		});
	}
	// Set thinking after model: Step Code resets thinking when the model changes.
	if (task.thinking !== undefined) {
		const option = findConfigOption(configOptions, "thinking");
		if (!option) throw new Error("agent does not expose a thinking config option");
		const value = matchConfigValue(option, task.thinking);
		await client.setConfigOption(sessionId, option.id ?? "thinking_level", value, {
			timeoutMs: requestTimeout,
			signal,
		});
	}
}

function createAccumulator(onUpdate) {
	const state = {
		text: "",
		thought: "",
		tools: new Map(),
		usage: null,
		permissions: [],
		plan: null,
		configOptions: null,
	};

	state.apply = (update) => {
		switch (update.sessionUpdate) {
			case "agent_message_chunk": {
				const text = update.content?.type === "text" ? update.content.text : "";
				if (text) {
					state.text += text;
					onUpdate?.({ type: "text", text, fullText: state.text });
				}
				break;
			}
			case "agent_thought_chunk": {
				const text = update.content?.type === "text" ? update.content.text : "";
				if (text) {
					state.thought += text;
					onUpdate?.({ type: "thought", text, fullThought: state.thought });
				}
				break;
			}
			case "tool_call": {
				const id = update.toolCallId ?? `tool-${state.tools.size + 1}`;
				const tool = {
					id,
					title: update.title ?? update.kind ?? "tool",
					kind: update.kind ?? null,
					status: update.status ?? "pending",
					rawInput: update.rawInput ?? null,
				};
				state.tools.set(id, tool);
				onUpdate?.({ type: "tool", tool: { ...tool } });
				break;
			}
			case "tool_call_update": {
				const id = update.toolCallId;
				const previous = state.tools.get(id) ?? {
					id,
					title: "tool",
					kind: null,
					status: "pending",
				};
				const tool = { ...previous };
				for (const key of [
					"title",
					"kind",
					"status",
					"rawInput",
					"rawOutput",
					"content",
					"locations",
				]) {
					if (update[key] !== undefined) tool[key] = update[key];
				}
				state.tools.set(id, tool);
				onUpdate?.({ type: "tool", tool: { ...tool } });
				break;
			}
			case "plan": {
				state.plan = update.entries ?? update;
				onUpdate?.({ type: "plan", plan: state.plan });
				break;
			}
			case "usage_update": {
				state.usage = { used: update.used ?? null, size: update.size ?? null };
				onUpdate?.({ type: "usage", usage: state.usage });
				break;
			}
			case "config_option_update": {
				state.configOptions = update.configOptions ?? [];
				onUpdate?.({ type: "config", configOptions: state.configOptions });
				break;
			}
			default:
				onUpdate?.({ type: "other", update });
		}
	};

	return state;
}

export class AcpWorker {
	constructor({ id, command, args = [], cwd = process.cwd(), env = process.env, log = () => {} }) {
		this.id = id;
		this.command = command;
		this.args = args;
		this.cwd = cwd;
		this.env = env;
		this.log = log;
		this.client = null;
		this.initialized = false;
		this.disposed = false;
	}

	get alive() {
		return !this.disposed && this.client !== null && this.client.alive;
	}

	get usable() {
		return !this.disposed;
	}

	ensureClient() {
		if (this.client?.alive) return this.client;
		this.initialized = false;
		this.client = new AcpClient({
			command: this.command,
			args: this.args,
			cwd: this.cwd,
			env: this.env,
			log: this.log,
		});
		return this.client;
	}

	async ensureReady(signal, timeoutMs) {
		const client = this.ensureClient();
		if (!this.initialized) {
			await client.initialize({ timeoutMs: Math.min(SESSION_REQUEST_TIMEOUT_MS, timeoutMs), signal });
			this.initialized = true;
		}
		return client;
	}

	async runTask(task, { signal, onUpdate } = {}) {
		const timeoutMs = task.timeoutMs;
		const controller = new AbortController();
		let timedOut = false;
		const externalAbort = () => {
			controller.abort(signal.reason instanceof Error ? signal.reason : new AcpAbortError());
		};
		if (signal) {
			if (signal.aborted) externalAbort();
			else signal.addEventListener("abort", externalAbort, { once: true });
		}
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new AcpTimeoutError(timeoutMs, "task"));
		}, timeoutMs);

		let sessionId = null;
		let state = null;
		try {
			const client = await this.ensureReady(controller.signal, timeoutMs);
			const session = task.resumeSessionId
				? await client.resumeSession(task.resumeSessionId, task.cwd, {
						timeoutMs: Math.min(SESSION_REQUEST_TIMEOUT_MS, timeoutMs),
						signal: controller.signal,
					})
				: await client.newSession(task.cwd, {
						timeoutMs: Math.min(SESSION_REQUEST_TIMEOUT_MS, timeoutMs),
						signal: controller.signal,
					});
			sessionId = task.resumeSessionId ?? session.sessionId;
			if (!sessionId) throw new Error("agent returned no sessionId");

			state = createAccumulator(onUpdate);
			const policy = task.permission ?? "allow";
			client.registerSession(sessionId, {
				onUpdate: (update) => state.apply(update),
				onPermission: async (params) => {
					const response = choosePermission(params, policy);
					state.permissions.push({ policy, response });
					onUpdate?.({
						type: "permission",
						policy,
						response,
						toolCall: params?.toolCall ?? null,
					});
					return response;
				},
			});

			await applyConfigOptions(
				client,
				sessionId,
				session.configOptions ?? [],
				task,
				controller.signal,
				timeoutMs,
			);

			const promptResult = await client.prompt(sessionId, task.prompt, {
				signal: controller.signal,
			});
			const stopReason = promptResult.stopReason ?? "end_turn";
			if (stopReason !== "end_turn") {
				throw new Error(`prompt stopped with reason: ${stopReason}`);
			}
			return {
				sessionId,
				stopReason,
				text: state.text,
				thought: state.thought,
				tools: [...state.tools.values()],
				usage: state.usage,
				plan: state.plan,
				permissions: state.permissions,
			};
		} catch (error) {
			if (timedOut) {
				throw new AcpTimeoutError(timeoutMs, "task");
			}
			if (controller.signal.aborted && signal?.aborted) {
				throw error instanceof AcpAbortError
					? error
					: new AcpAbortError(error instanceof Error ? error.message : String(error));
			}
			throw error;
		} finally {
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", externalAbort);
			if (sessionId && this.client?.alive) {
				this.client.unregisterSession(sessionId);
				if (controller.signal.aborted || timedOut) {
					this.client.cancel(sessionId);
				} else {
					await this.client.closeSession(sessionId).catch(() => {});
				}
			}
			if (timedOut || controller.signal.aborted || errorNeedsRestart(this.client)) {
				await this.dispose();
			}
		}
	}

	async dispose() {
		this.disposed = true;
		this.initialized = false;
		const client = this.client;
		this.client = null;
		if (client) await client.close();
	}
}

function errorNeedsRestart(client) {
	return !client || !client.alive;
}
