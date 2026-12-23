import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AgySubDriver } from "../src/agy-acp-driver.ts";
import { ClaudeSubDriver } from "../src/claude-driver.ts";
import registerExtension, { isDisabledBinaryOverride, resolveRunnerBinary } from "../src/index.ts";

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
	const providers = new Map<string, unknown>();
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const pi = {
		registerProvider(id: string, config: unknown) {
			providers.set(id, config);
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
			await withEnv({ PI_AGY_SUB_BIN: undefined, PI_CLAUDE_SUB_BIN: undefined }, async () => {
				const { pi, providers, handlers } = createMockPi();
				registerExtension(pi as any);
				assert.deepEqual([...providers.keys()].sort(), ["antigravity", "claude-code"]);
				const claudeModels = (providers.get("claude-code") as { models: Array<{ id: string; contextWindow: number }> }).models;
				assert.deepEqual(
					claudeModels.map((m) => [m.id, m.contextWindow]),
					[
						["claude-opus-5-5", 1000000],
						["claude-sonnet-5-5", 1000000],
					],
				);
				assert.equal(handlers.get("session_shutdown")?.length, 1);
				await handlers.get("session_shutdown")![0]!();
			});
		});
	});

	it("honors explicit binary paths even when PATH has no binaries", async () => {
		await withTempPath([], async () => {
			await withEnv(
				{ PI_AGY_SUB_BIN: "/custom/agy", PI_CLAUDE_SUB_BIN: "/custom/claude" },
				async () => {
					const { pi, providers, handlers } = createMockPi();
					registerExtension(pi as any);
					assert.deepEqual([...providers.keys()].sort(), ["antigravity", "claude-code"]);
					await handlers.get("session_shutdown")![0]!();
				},
			);
		});
	});

	it("disables individual or all providers via off/0 even when present on PATH", async () => {
		await withTempPath(["agy", "claude"], async () => {
			await withEnv({ PI_AGY_SUB_BIN: "OFF", PI_CLAUDE_SUB_BIN: "" }, async () => {
				const { pi, providers, handlers } = createMockPi();
				registerExtension(pi as any);
				assert.deepEqual([...providers.keys()], ["claude-code"]);
				await handlers.get("session_shutdown")![0]!();
			});

			await withEnv({ PI_AGY_SUB_BIN: "", PI_CLAUDE_SUB_BIN: "0" }, async () => {
				const { pi, providers, handlers } = createMockPi();
				registerExtension(pi as any);
				assert.deepEqual([...providers.keys()], ["antigravity"]);
				await handlers.get("session_shutdown")![0]!();
			});

			const beforeExitListeners = process.listenerCount("exit");
			await withEnv({ PI_AGY_SUB_BIN: "off", PI_CLAUDE_SUB_BIN: "0" }, () => {
				const { pi, providers, handlers } = createMockPi();
				registerExtension(pi as any);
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
