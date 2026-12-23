import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { AgySubDriver } from "../src/agy-acp-driver.ts";
import { CLAUDE_API, CLAUDE_BASE_URL, CLAUDE_PROVIDER_ID, ClaudeSubDriver } from "../src/claude-driver.ts";
import registerExtension, { isDisabledBinaryOverride, resolveRunnerBinary } from "../src/index.ts";
import { DEFAULT_REFRESH_TTL_MS, resolveBinarySourceTag } from "../src/model-catalog.ts";

function withTempPath(binaries: string[], fn: (binDir: string) => void | Promise<void>) {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-bin-test-"));
	const binDir = path.join(tmpRoot, "bin");
	fs.mkdirSync(binDir);
	for (const name of binaries) {
		fs.writeFileSync(path.join(binDir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	}
	const prevPath = process.env.PATH;
	process.env.PATH = binDir;
	const cleanup = () => {
		process.env.PATH = prevPath;
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	};
	try {
		const result = fn(binDir);
		if (result && typeof (result as Promise<void>).finally === "function") {
			return (result as Promise<void>).finally(cleanup);
		}
		cleanup();
		return undefined;
	} catch (err) {
		cleanup();
		throw err;
	}
}

function withEnv(
	overrides: Record<string, string | undefined>,
	fn: () => void | Promise<void>,
) {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	const restore = () => {
		for (const [key, value] of saved.entries()) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	try {
		const result = fn();
		if (result && typeof (result as Promise<void>).finally === "function") {
			return (result as Promise<void>).finally(restore);
		}
		restore();
		return undefined;
	} catch (err) {
		restore();
		throw err;
	}
}

function createMockPi() {
	const providers = new Map<string, any>();
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const pi = {
		registerProvider(providerOrId: string | { id: string }, config?: unknown) {
			if (typeof providerOrId === "string") {
				providers.set(providerOrId, config);
			} else {
				providers.set(providerOrId.id, providerOrId);
			}
		},
		on(event: string, fn: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
	};
	return { pi, providers, handlers };
}

async function collectEvents(stream: AsyncIterable<any>): Promise<any[]> {
	const events: any[] = [];
	for await (const evt of stream) {
		events.push(evt);
	}
	return events;
}

describe("resolveRunnerBinary", () => {
	it("returns explicit override paths and trims surrounding whitespace", () => {
		withTempPath([], () => {
			assert.equal(resolveRunnerBinary("/opt/bin/agy", "agy"), "/opt/bin/agy");
			assert.equal(resolveRunnerBinary("  /custom/claude  ", "claude"), "/custom/claude");
		});
	});

	it("disables the provider for case-insensitive off or 0 even when binary is on PATH", () => {
		withTempPath(["agy", "claude"], () => {
			for (const disabled of ["off", "OFF", "Off", " off ", "0", " 0 "]) {
				assert.equal(isDisabledBinaryOverride(disabled), true);
				assert.equal(resolveRunnerBinary(disabled, "agy"), null);
				assert.equal(resolveRunnerBinary(disabled, "claude"), null);
			}
			assert.equal(isDisabledBinaryOverride(undefined), false);
			assert.equal(isDisabledBinaryOverride(""), false);
			assert.equal(isDisabledBinaryOverride("/usr/bin/agy"), false);
		});
	});

	it("discovers binaries on PATH when override is unset or empty", () => {
		withTempPath(["agy"], (binDir) => {
			const expectedAgy = path.join(binDir, "agy");
			assert.equal(resolveRunnerBinary(undefined, "agy"), expectedAgy);
			assert.equal(resolveRunnerBinary("", "agy"), expectedAgy);
			assert.equal(resolveRunnerBinary("   ", "agy"), expectedAgy);
			assert.equal(resolveRunnerBinary(undefined, "claude"), null);
			assert.equal(resolveRunnerBinary("", "claude"), null);
		});
	});
});

describe("extension provider registration", () => {
	it("auto-discovers available providers from PATH when env vars are unset", async () => {
		await withTempPath(["agy", "claude"], async () => {
			await withEnv(
				{
					PI_AGY_SUB_BIN: undefined,
					PI_CLAUDE_SUB_BIN: undefined,
					PI_OFFLINE: "1",
					PI_CODING_AGENT_DIR: path.join(os.tmpdir(), "nonexistent-pi-agent-dir"),
				},
				async () => {
					const { pi, providers, handlers } = createMockPi();
					await registerExtension(pi as any);
					assert.deepEqual([...providers.keys()].sort(), ["antigravity", "claude-code"]);
					for (const id of ["antigravity", "claude-code"]) {
						const provider = providers.get(id);
						assert.equal(provider.id, id);
						assert.equal(provider.refreshModelsAuth, "configured");
						assert.equal(typeof provider.refreshModels, "function");
						assert.equal(typeof provider.getDefaultModelId, "function");
						assert.deepEqual(provider.getModels(), []);
						const check = await provider.auth.apiKey.check({
							ctx: {} as any,
							signal: new AbortController().signal,
						});
						assert.equal(check?.type, "api_key");
					}
					assert.equal(handlers.get("session_shutdown")?.length, 1);
					await handlers.get("session_shutdown")![0]!();
				},
			);
		});
	});

	it("honors explicit binary paths even when PATH has no binaries", async () => {
		await withTempPath([], async () => {
			await withEnv(
				{
					PI_AGY_SUB_BIN: "/custom/agy",
					PI_CLAUDE_SUB_BIN: "/custom/claude",
					PI_OFFLINE: "1",
				},
				async () => {
					const { pi, providers, handlers } = createMockPi();
					await registerExtension(pi as any);
					assert.deepEqual([...providers.keys()].sort(), ["antigravity", "claude-code"]);
					await handlers.get("session_shutdown")![0]!();
				},
			);
		});
	});

	it("disables individual or all providers via off/0 even when present on PATH", async () => {
		await withTempPath(["agy", "claude"], async () => {
			await withEnv({ PI_AGY_SUB_BIN: "OFF", PI_CLAUDE_SUB_BIN: "", PI_OFFLINE: "1" }, async () => {
				const { pi, providers, handlers } = createMockPi();
				await registerExtension(pi as any);
				assert.deepEqual([...providers.keys()], ["claude-code"]);
				await handlers.get("session_shutdown")![0]!();
			});

			await withEnv({ PI_AGY_SUB_BIN: "", PI_CLAUDE_SUB_BIN: "0", PI_OFFLINE: "1" }, async () => {
				const { pi, providers, handlers } = createMockPi();
				await registerExtension(pi as any);
				assert.deepEqual([...providers.keys()], ["antigravity"]);
				await handlers.get("session_shutdown")![0]!();
			});

			const beforeExitListeners = process.listenerCount("exit");
			await withEnv({ PI_AGY_SUB_BIN: "off", PI_CLAUDE_SUB_BIN: "0", PI_OFFLINE: "1" }, async () => {
				const { pi, providers, handlers } = createMockPi();
				await registerExtension(pi as any);
				assert.equal(providers.size, 0);
				assert.equal(handlers.size, 0);
				assert.equal(process.listenerCount("exit"), beforeExitListeners);
			});
		});
	});

	it("rejects stream execution cleanly if runtime env disables the binary", async () => {
		await withEnv({ PI_AGY_SUB_BIN: "OFF", PI_CLAUDE_SUB_BIN: "0" }, async () => {
			const agyDriver = new AgySubDriver("/custom/agy");
			const claudeDriver = new ClaudeSubDriver("/custom/claude");
			try {
				const agyEvents = await collectEvents(
					agyDriver.streamSimple(
						{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
						{ messages: [{ role: "user", content: "hi" }] } as any,
					),
				);
				const agyErr = agyEvents.find((e) => e.type === "error");
				assert.ok(agyErr);
				assert.match(agyErr.error.errorMessage, /disabled via PI_AGY_SUB_BIN/i);
				assert.equal((agyDriver as any).session.sandboxDir, null);

				const claudeEvents = await collectEvents(
					claudeDriver.streamSimple(
						{ id: "claude-opus-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any,
						{ messages: [{ role: "user", content: "hi" }] } as any,
					),
				);
				const claudeErr = claudeEvents.find((e) => e.type === "error");
				assert.ok(claudeErr);
				assert.match(claudeErr.error.errorMessage, /disabled via PI_CLAUDE_SUB_BIN/i);
			} finally {
				await agyDriver.dispose();
				await claudeDriver.dispose();
			}
		});
	});
});

describe("warm-start catalog staleness and re-probe", () => {
	function writeFakeClaudeProbe(scriptPath: string, modelId: string, countFile: string): void {
		fs.writeFileSync(
			scriptPath,
			`import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
		console.log(JSON.stringify({
			type: "control_response",
			response: {
				subtype: "success",
				request_id: msg.request_id,
				response: {
					models: [
						{
							value: "default",
							resolvedModel: ${JSON.stringify(modelId)},
							description: "Use the default model",
							supportsEffort: true,
							supportedEffortLevels: ["low", "medium", "high"],
						},
					],
				},
			},
		}));
	}
});
`,
			{ mode: 0o755 },
		);
	}

	function makeStaleEntry(modelId: string, source: string, checkedAt: number) {
		return {
			models: [
				{
					id: modelId,
					name: modelId,
					api: CLAUDE_API,
					provider: CLAUDE_PROVIDER_ID,
					baseUrl: CLAUDE_BASE_URL,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_000_000,
					maxTokens: 128_000,
				},
			],
			source,
			checkedAt,
		};
	}

	function makeInMemoryStore(initial: Record<string, any>) {
		const map = new Map<string, any>(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
		return {
			map,
			async read(providerId: string) {
				const entry = map.get(providerId);
				return entry ? structuredClone(entry) : undefined;
			},
			async write(providerId: string, entry: any) {
				map.set(providerId, structuredClone(entry));
			},
			async delete(providerId: string) {
				map.delete(providerId);
			},
		};
	}

	it("re-probes on startup when cached checkedAt is expired and overwrites stale modelsStore during allowNetwork=false", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-warm-ttl-test-"));
		const agentDir = path.join(tmpRoot, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		const countFile = path.join(tmpRoot, "probe-count.txt");
		writeFakeClaudeProbe(fakeClaude, "claude-opus-fresh", countFile);

		const source = resolveBinarySourceTag(fakeClaude);
		const staleEntry = makeStaleEntry(
			"claude-opus-stale",
			source,
			Date.now() - DEFAULT_REFRESH_TTL_MS - 60_000,
		);
		fs.writeFileSync(
			path.join(agentDir, "models-store.json"),
			JSON.stringify({ [CLAUDE_PROVIDER_ID]: staleEntry }),
		);

		try {
			await withEnv(
				{
					PI_AGY_SUB_BIN: "off",
					PI_CLAUDE_SUB_BIN: fakeClaude,
					PI_OFFLINE: undefined,
					PI_CODING_AGENT_DIR: agentDir,
				},
				async () => {
					const { pi, providers, handlers } = createMockPi();
					await registerExtension(pi as any);
					const provider = providers.get(CLAUDE_PROVIDER_ID);
					assert.ok(provider);
					assert.deepEqual(
						provider.getModels().map((m: any) => m.id),
						["claude-opus-fresh"],
					);
					assert.equal(provider.getDefaultModelId(), "claude-opus-fresh");

					// Probe must have run exactly once on startup.
					const probeLines = fs.readFileSync(countFile, "utf8").trim().split("\n");
					assert.equal(probeLines.length, 1);

					// Models.refresh({ allowNetwork: false }) with the old stale entry in modelsStore
					// must overwrite modelsStore with the freshly probed catalog instead of reverting.
					const modelsStore = makeInMemoryStore({ [CLAUDE_PROVIDER_ID]: staleEntry });
					const models = createModels({ modelsStore });
					models.setProvider(provider);
					await models.refresh({ allowNetwork: false });

					assert.deepEqual(
						provider.getModels().map((m: any) => m.id),
						["claude-opus-fresh"],
					);
					const persisted = modelsStore.map.get(CLAUDE_PROVIDER_ID);
					assert.deepEqual(
						persisted.models.map((m: any) => m.id),
						["claude-opus-fresh"],
					);
					assert.equal(persisted.source, source);
					assert.ok(persisted.checkedAt > staleEntry.checkedAt);

					await handlers.get("session_shutdown")![0]!();
				},
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("re-probes on startup when binary source tag changes and overwrites stale modelsStore", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-warm-source-test-"));
		const agentDir = path.join(tmpRoot, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const fakeClaudeV2 = path.join(tmpRoot, "fake-claude-v2.mjs");
		const countFile = path.join(tmpRoot, "probe-count.txt");
		writeFakeClaudeProbe(fakeClaudeV2, "claude-opus-v2", countFile);

		const staleEntry = makeStaleEntry("claude-opus-v1", "v1:/old/path/claude-v1", Date.now());
		fs.writeFileSync(
			path.join(agentDir, "models-store.json"),
			JSON.stringify({ [CLAUDE_PROVIDER_ID]: staleEntry }),
		);

		try {
			await withEnv(
				{
					PI_AGY_SUB_BIN: "off",
					PI_CLAUDE_SUB_BIN: fakeClaudeV2,
					PI_OFFLINE: undefined,
					PI_CODING_AGENT_DIR: agentDir,
				},
				async () => {
					const { pi, providers, handlers } = createMockPi();
					await registerExtension(pi as any);
					const provider = providers.get(CLAUDE_PROVIDER_ID);
					assert.ok(provider);
					assert.deepEqual(
						provider.getModels().map((m: any) => m.id),
						["claude-opus-v2"],
					);

					const probeLines = fs.readFileSync(countFile, "utf8").trim().split("\n");
					assert.equal(probeLines.length, 1);

					const modelsStore = makeInMemoryStore({ [CLAUDE_PROVIDER_ID]: staleEntry });
					const models = createModels({ modelsStore });
					models.setProvider(provider);
					await models.refresh({ allowNetwork: false });

					const persisted = modelsStore.map.get(CLAUDE_PROVIDER_ID);
					assert.deepEqual(
						persisted.models.map((m: any) => m.id),
						["claude-opus-v2"],
					);
					assert.equal(persisted.source, resolveBinarySourceTag(fakeClaudeV2));

					await handlers.get("session_shutdown")![0]!();
				},
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("retains cached catalog without throwing when a stale startup re-probe fails", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-warm-fail-test-"));
		const agentDir = path.join(tmpRoot, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const failingClaude = path.join(tmpRoot, "failing-claude.mjs");
		fs.writeFileSync(failingClaude, "process.exit(1);\n", { mode: 0o755 });

		const staleEntry = makeStaleEntry(
			"claude-opus-cached",
			resolveBinarySourceTag(failingClaude),
			Date.now() - DEFAULT_REFRESH_TTL_MS - 60_000,
		);
		fs.writeFileSync(
			path.join(agentDir, "models-store.json"),
			JSON.stringify({ [CLAUDE_PROVIDER_ID]: staleEntry }),
		);

		try {
			await withEnv(
				{
					PI_AGY_SUB_BIN: "off",
					PI_CLAUDE_SUB_BIN: failingClaude,
					PI_OFFLINE: undefined,
					PI_CODING_AGENT_DIR: agentDir,
				},
				async () => {
					const { pi, providers, handlers } = createMockPi();
					await registerExtension(pi as any);
					const provider = providers.get(CLAUDE_PROVIDER_ID);
					assert.ok(provider);
					assert.deepEqual(
						provider.getModels().map((m: any) => m.id),
						["claude-opus-cached"],
					);
					await handlers.get("session_shutdown")![0]!();
				},
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("hydrates fresh persisted catalog and defaultModelId on warm start with zero subprocess probes", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-warm-hit-test-"));
		const agentDir = path.join(tmpRoot, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		const countFile = path.join(tmpRoot, "probe-count.txt");
		writeFakeClaudeProbe(fakeClaude, "claude-opus-should-not-run", countFile);

		const source = resolveBinarySourceTag(fakeClaude);
		const freshEntry = {
			models: [
				{
					id: "claude-haiku-5-5",
					name: "Claude Haiku 5.5",
					api: CLAUDE_API,
					provider: CLAUDE_PROVIDER_ID,
					baseUrl: CLAUDE_BASE_URL,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_000_000,
					maxTokens: 128_000,
				},
				{
					id: "claude-opus-5-5",
					name: "Claude Opus 5.5",
					api: CLAUDE_API,
					provider: CLAUDE_PROVIDER_ID,
					baseUrl: CLAUDE_BASE_URL,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_000_000,
					maxTokens: 128_000,
				},
			],
			source,
			checkedAt: Date.now() - 10_000,
			etag: "default:claude-opus-5-5",
		};
		fs.writeFileSync(
			path.join(agentDir, "models-store.json"),
			JSON.stringify({ [CLAUDE_PROVIDER_ID]: freshEntry }),
		);

		try {
			await withEnv(
				{
					PI_AGY_SUB_BIN: "off",
					PI_CLAUDE_SUB_BIN: fakeClaude,
					PI_OFFLINE: undefined,
					PI_CODING_AGENT_DIR: agentDir,
				},
				async () => {
					const { pi, providers, handlers } = createMockPi();
					await registerExtension(pi as any);
					const provider = providers.get(CLAUDE_PROVIDER_ID);
					assert.ok(provider);
					assert.deepEqual(
						provider.getModels().map((m: any) => m.id),
						["claude-haiku-5-5", "claude-opus-5-5"],
					);
					assert.equal(provider.getDefaultModelId(), "claude-opus-5-5");
					assert.equal(fs.existsSync(countFile), false);
					await handlers.get("session_shutdown")![0]!();
				},
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
