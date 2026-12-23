import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { Api, Model, RefreshModelsContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	AGY_API,
	AGY_BASE_URL,
	AGY_PROVIDER_ID,
	discoverAgyModels,
} from "../src/agy-acp-driver.ts";
import {
	CLAUDE_API,
	CLAUDE_BASE_URL,
	CLAUDE_PROVIDER_ID,
	discoverClaudeModels,
} from "../src/claude-driver.ts";
import {
	createSubscriptionProvider,
	DEFAULT_REFRESH_TTL_MS,
	isOfflineEnv,
	isPersistedCatalogFresh,
	normalizeAgyCatalog,
	normalizeClaudeCatalog,
	readPersistedCatalog,
	resolveBinarySourceTag,
	resolveFamilyModelMetadata,
} from "../src/model-catalog.ts";

describe("resolveFamilyModelMetadata", () => {
	it("returns Gemini family defaults", () => {
		assert.deepEqual(resolveFamilyModelMetadata("gemini-4-neon"), {
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		});
		assert.deepEqual(resolveFamilyModelMetadata("gemini-5-next"), {
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		});
	});

	it("distinguishes modern 1M Claude models from legacy 200K Claude 3/4.0-4.5 models", () => {
		for (const id of [
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
			"claude-fable-5-2",
			"claude-opus-4-6",
			"claude-sonnet-4-6",
			"claude-opus-6-0",
		]) {
			assert.deepEqual(resolveFamilyModelMetadata(id), {
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			});
		}

		for (const id of [
			"claude-3-7-sonnet-20250219",
			"claude-sonnet-4-20250514",
			"claude-opus-4-5-20251101",
			"claude-haiku-4-5",
		]) {
			assert.deepEqual(resolveFamilyModelMetadata(id), {
				contextWindow: 200_000,
				maxTokens: 64_000,
			});
		}

		assert.deepEqual(resolveFamilyModelMetadata("claude-sonnet-4-5", "claude-sonnet-4-5[1m]"), {
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
	});

	it("falls back safely for unknown model families", () => {
		assert.deepEqual(resolveFamilyModelMetadata("future-model-x"), {
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		assert.deepEqual(resolveFamilyModelMetadata("future-model-x", "future-model-x[1m]"), {
			contextWindow: 1_000_000,
			maxTokens: 64_000,
		});
	});
});

describe("normalizeAgyCatalog", () => {
	const opts = {
		providerId: AGY_PROVIDER_ID,
		api: AGY_API,
		baseUrl: AGY_BASE_URL,
	};

	it("groups effort variants, keeps non-tiered models, and derives family defaults", () => {
		const catalog = normalizeAgyCatalog(
			{
				models: {
					currentModelId: "gemini-4-neon-high",
					availableModels: [
						{ modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
						{ modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
						{ modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
						{ modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
						{ modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
						{ modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
						{ modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
						{ modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
						{ modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
						{ modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
						{ modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
					],
				},
				configOptions: [
					{
						id: "model",
						category: "model",
						currentValue: "gemini-4-neon",
						options: [
							{ value: "gemini-4-neon", name: "Gemini Neon" },
							{ value: "gemini-4-carbon", name: "Gemini Carbon" },
							{ value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
							{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
						],
					},
				],
			},
			opts,
		);

		assert.equal(catalog.defaultModelId, "gemini-4-neon");
		assert.deepEqual(
			catalog.models.map((m) => m.id),
			["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator", "claude-opus-5-5"],
		);

		const neon = catalog.models[0]!;
		assert.equal(neon.name, "Gemini Neon");
		assert.equal(neon.contextWindow, 1_048_576);
		assert.equal(neon.maxTokens, 65_536);
		assert.equal(neon.reasoning, true);
		assert.deepEqual(neon.thinkingLevelMap, {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: null,
		});

		const carbon = catalog.models[1]!;
		assert.deepEqual(carbon.thinkingLevelMap, {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});

		const orchestrator = catalog.models[2]!;
		assert.equal(orchestrator.reasoning, false);
		assert.equal(orchestrator.thinkingLevelMap, undefined);

		const claudeViaAgy = catalog.models[3]!;
		assert.equal(claudeViaAgy.contextWindow, 1_000_000);
		assert.equal(claudeViaAgy.maxTokens, 128_000);
	});

	it("works when configOptions are absent", () => {
		const catalog = normalizeAgyCatalog(
			{
				models: {
					currentModelId: "gemini-5-nova-medium",
					availableModels: [
						{ modelId: "gemini-5-nova-low", name: "Gemini Nova (Low)" },
						{ modelId: "gemini-5-nova-medium", name: "Gemini Nova (Medium)" },
					],
				},
			},
			opts,
		);

		assert.equal(catalog.defaultModelId, "gemini-5-nova");
		assert.equal(catalog.models.length, 1);
		assert.equal(catalog.models[0]!.id, "gemini-5-nova");
		assert.equal(catalog.models[0]!.name, "Gemini Nova");
	});
});

describe("normalizeClaudeCatalog", () => {
	const opts = {
		providerId: CLAUDE_PROVIDER_ID,
		api: CLAUDE_API,
		baseUrl: CLAUDE_BASE_URL,
	};

	it("registers exact resolvedModel IDs, deduplicates default, and builds effort maps", () => {
		const catalog = normalizeClaudeCatalog(
			{
				models: [
					{
						value: "default",
						resolvedModel: "claude-opus-5-5",
						displayName: "Default (recommended)",
						description: "Use the default model (currently Opus 5.5) · $4/$20 per Mtok",
						supportsEffort: true,
						supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
						supportsThinkingOff: false,
					},
					{
						value: "opus",
						resolvedModel: "claude-opus-5-5",
						displayName: "Opus",
						description: "Opus 5.5 · For complex work",
						supportsEffort: true,
						supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
						supportsThinkingOff: false,
					},
					{
						value: "claude-fable-5-2[1m]",
						resolvedModel: "claude-fable-5-2",
						displayName: "Fable",
						description: "Fable 5.2 · Most capable",
						supportsEffort: true,
						supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
						supportsThinkingOff: false,
					},
					{
						value: "haiku",
						resolvedModel: "claude-haiku-5-5",
						displayName: "Haiku",
						description: "Haiku 5.5 · Fastest",
						supportsEffort: true,
						supportedEffortLevels: ["low", "medium", "high"],
						supportsThinkingOff: true,
					},
					{
						value: "legacy-fast",
						resolvedModel: "claude-legacy-fast",
						displayName: "Legacy Fast",
						description: "Legacy Fast · No reasoning",
						supportsEffort: false,
						supportedEffortLevels: [],
						supportsThinkingOff: true,
					},
				],
			},
			opts,
		);

		assert.equal(catalog.defaultModelId, "claude-opus-5-5");
		assert.deepEqual(
			catalog.models.map((m) => [m.id, m.name, m.contextWindow, m.maxTokens]),
			[
				["claude-opus-5-5", "Claude Opus 5.5", 1_000_000, 128_000],
				["claude-fable-5-2", "Claude Fable 5.2", 1_000_000, 128_000],
				["claude-haiku-5-5", "Claude Haiku 5.5", 1_000_000, 128_000],
				["claude-legacy-fast", "Claude Legacy Fast", 1_000_000, 128_000],
			],
		);
		assert.deepEqual(catalog.models[0]!.thinkingLevelMap, {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
		// Effort-tiered Claude models must not expose an "off" tier even when supportsThinkingOff=true.
		assert.equal(catalog.models[2]!.reasoning, true);
		assert.equal(catalog.models[2]!.thinkingLevelMap?.off, null);
		assert.equal(catalog.models[2]!.thinkingLevelMap?.low, "low");
		assert.equal(catalog.models[2]!.thinkingLevelMap?.xhigh, null);
		// Non-reasoning Claude models omit thinkingLevelMap even when supportsThinkingOff=true.
		assert.equal(catalog.models[3]!.reasoning, false);
		assert.equal(catalog.models[3]!.thinkingLevelMap, undefined);
	});
});

describe("isOfflineEnv", () => {
	it("matches Pi isTruthyEnvFlag semantics for PI_OFFLINE", () => {
		for (const truthy of ["1", "true", "TRUE", " True ", "yes", "YES", " yes "]) {
			assert.equal(isOfflineEnv({ PI_OFFLINE: truthy }), true, `expected truthy for ${JSON.stringify(truthy)}`);
		}
		for (const falsy of ["0", "false", "FALSE", "no", "NO", "off", "OFF", "", "   ", undefined]) {
			assert.equal(
				isOfflineEnv(falsy === undefined ? {} : { PI_OFFLINE: falsy }),
				false,
				`expected falsy for ${JSON.stringify(falsy)}`,
			);
		}
	});
});

describe("isPersistedCatalogFresh", () => {
	it("checks non-empty models, checkedAt TTL, and binary source tag", () => {
		const bin = "/fake/bin/claude";
		const source = resolveBinarySourceTag(bin);
		const now = 10_000_000;
		const model: Model<Api> = {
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
		};

		assert.equal(
			isPersistedCatalogFresh(
				{ catalog: { models: [model] }, source, checkedAt: now - 1000 },
				bin,
				DEFAULT_REFRESH_TTL_MS,
				now,
			),
			true,
		);
		assert.equal(
			isPersistedCatalogFresh(
				{ catalog: { models: [model] }, source, checkedAt: now - DEFAULT_REFRESH_TTL_MS },
				bin,
				DEFAULT_REFRESH_TTL_MS,
				now,
			),
			false,
		);
		assert.equal(
			isPersistedCatalogFresh(
				{ catalog: { models: [model] }, source: "v1:/other/claude", checkedAt: now - 1000 },
				bin,
				DEFAULT_REFRESH_TTL_MS,
				now,
			),
			false,
		);
		assert.equal(
			isPersistedCatalogFresh(
				{ catalog: { models: [model] }, source, checkedAt: undefined },
				bin,
				DEFAULT_REFRESH_TTL_MS,
				now,
			),
			false,
		);
		assert.equal(isPersistedCatalogFresh(undefined, bin, DEFAULT_REFRESH_TTL_MS, now), false);
	});
});

describe("createSubscriptionProvider", () => {
	function makeModel(id: string): Model<Api> {
		return {
			id,
			name: id,
			api: CLAUDE_API,
			provider: CLAUDE_PROVIDER_ID,
			baseUrl: CLAUDE_BASE_URL,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		};
	}

	function makeRefreshHarness(overrides: Partial<RefreshModelsContext> = {}) {
		let persisted: unknown = undefined;
		const controller = new AbortController();
		const ctx: RefreshModelsContext = {
			allowNetwork: true,
			signal: controller.signal,
			publish: async (publication) => {
				if ("persist" in publication) {
					persisted = publication.persist;
				}
				publication.update?.();
				return true;
			},
			...overrides,
		};
		return { ctx, getPersisted: () => persisted };
	}

	it("persists initialCatalog during allowNetwork=false, skips probe when cache fresh, and re-probes on force or source change", async () => {
		let discoverCalls = 0;
		let currentBin = "/fake/bin/claude-v1";
		let clock = 1_000_000;
		const initialSource = resolveBinarySourceTag(currentBin);

		const provider = createSubscriptionProvider({
			id: CLAUDE_PROVIDER_ID,
			name: "Claude Code",
			api: CLAUDE_API,
			baseUrl: CLAUDE_BASE_URL,
			authName: "Claude Code CLI subscription",
			authApiKey: "claude-code-subscription",
			resolveBinary: () => currentBin,
			discover: async () => {
				discoverCalls++;
				return {
					models: [makeModel(`claude-opus-5-${discoverCalls + 1}`)],
					defaultModelId: `claude-opus-5-${discoverCalls + 1}`,
				};
			},
			streamSimple: (() => {
				throw new Error("not used");
			}) as any,
			initialCatalog: {
				models: [makeModel("claude-opus-5-1")],
				defaultModelId: "claude-opus-5-1",
			},
			initialSource,
			refreshTtlMs: 10_000,
			now: () => clock,
		});

		// 1. Offline/cache phase persists initialCatalog without probing
		const h1 = makeRefreshHarness({ allowNetwork: false });
		await provider.refreshModels!(h1.ctx);
		assert.equal(discoverCalls, 0);
		assert.deepEqual(
			provider.getModels().map((m) => m.id),
			["claude-opus-5-1"],
		);
		const storedEntry = h1.getPersisted() as {
			models: Model<Api>[];
			checkedAt: number;
			source: string;
		};
		assert.equal(storedEntry.source, initialSource);

		// 2. Online refresh within TTL & matching source -> skips subprocess
		clock += 5_000;
		await provider.refreshModels!(
			makeRefreshHarness({ allowNetwork: true, stored: storedEntry }).ctx,
		);
		assert.equal(discoverCalls, 0);

		// 3. Forced refresh -> re-probes even within TTL
		await provider.refreshModels!(
			makeRefreshHarness({ allowNetwork: true, force: true, stored: storedEntry }).ctx,
		);
		assert.equal(discoverCalls, 1);
		assert.deepEqual(
			provider.getModels().map((m) => m.id),
			["claude-opus-5-2"],
		);

		// 4. Binary path change -> source mismatch triggers re-probe
		currentBin = "/fake/bin/claude-v2";
		await provider.refreshModels!(
			makeRefreshHarness({ allowNetwork: true, stored: storedEntry }).ctx,
		);
		assert.equal(discoverCalls, 2);
		assert.deepEqual(
			provider.getModels().map((m) => m.id),
			["claude-opus-5-3"],
		);
	});

	it("retains restored cached models when a live discovery probe fails", async () => {
		const cached = makeModel("claude-opus-5-5");
		const provider = createSubscriptionProvider({
			id: CLAUDE_PROVIDER_ID,
			name: "Claude Code",
			api: CLAUDE_API,
			baseUrl: CLAUDE_BASE_URL,
			authName: "Claude Code CLI subscription",
			authApiKey: "claude-code-subscription",
			resolveBinary: () => "/fake/bin/claude",
			discover: async () => {
				throw new Error("CLI unavailable");
			},
			streamSimple: (() => {
				throw new Error("not used");
			}) as any,
		});

		await assert.rejects(
			() =>
				provider.refreshModels!(
					makeRefreshHarness({
						allowNetwork: true,
						force: true,
						stored: { models: [cached], checkedAt: 0, source: "v1:/fake/bin/claude" },
					}).ctx,
				),
			/CLI unavailable/,
		);
		assert.deepEqual(
			provider.getModels().map((m) => m.id),
			["claude-opus-5-5"],
		);
	});

	it("retains restored cached models and skips models-store overwrite when discover resolves with empty models", async () => {
		const cached = makeModel("claude-opus-5-5");
		const storedEntry = {
			models: [cached],
			checkedAt: 1,
			source: "v1:/fake/bin/claude",
			etag: "default:claude-opus-5-5",
		};
		const provider = createSubscriptionProvider({
			id: CLAUDE_PROVIDER_ID,
			name: "Claude Code",
			api: CLAUDE_API,
			baseUrl: CLAUDE_BASE_URL,
			authName: "Claude Code CLI subscription",
			authApiKey: "claude-code-subscription",
			resolveBinary: () => "/fake/bin/claude",
			discover: async () => ({ models: [], defaultModelId: undefined }),
			streamSimple: (() => {
				throw new Error("not used");
			}) as any,
		});

		const harness = makeRefreshHarness({
			allowNetwork: true,
			force: true,
			stored: storedEntry,
		});
		await assert.rejects(
			() => provider.refreshModels!(harness.ctx),
			/Model discovery returned no models for claude-code/,
		);
		assert.deepEqual(
			provider.getModels().map((m) => m.id),
			["claude-opus-5-5"],
		);
		assert.equal(provider.getDefaultModelId!(), "claude-opus-5-5");
		assert.equal(harness.getPersisted(), undefined);
	});

	it("does not double-probe on immediate allowNetwork=true refresh when initialSource is omitted", async () => {
		let discoverCalls = 0;
		const bin = "/fake/bin/claude";
		const provider = createSubscriptionProvider({
			id: CLAUDE_PROVIDER_ID,
			name: "Claude Code",
			api: CLAUDE_API,
			baseUrl: CLAUDE_BASE_URL,
			authName: "Claude Code CLI subscription",
			authApiKey: "claude-code-subscription",
			resolveBinary: () => bin,
			discover: async () => {
				discoverCalls++;
				return {
					models: [makeModel("claude-opus-reprobed")],
					defaultModelId: "claude-opus-reprobed",
				};
			},
			streamSimple: (() => {
				throw new Error("not used");
			}) as any,
			initialCatalog: {
				models: [makeModel("claude-opus-5-5")],
				defaultModelId: "claude-opus-5-5",
			},
			refreshTtlMs: 60_000,
			now: () => 5_000_000,
		});

		const harness = makeRefreshHarness({ allowNetwork: true });
		await provider.refreshModels!(harness.ctx);
		assert.equal(discoverCalls, 0);
		assert.deepEqual(
			provider.getModels().map((m) => m.id),
			["claude-opus-5-5"],
		);
		const persisted = harness.getPersisted() as { source?: string };
		assert.equal(persisted.source, resolveBinarySourceTag(bin));
	});

	it("preserves non-first defaultModelId across two-phase Models.refresh and warm-start models-store hydration", async () => {
		const storeMap = new Map<string, any>();
		const modelsStore = {
			async read(providerId: string) {
				const entry = storeMap.get(providerId);
				return entry ? structuredClone(entry) : undefined;
			},
			async write(providerId: string, entry: any) {
				storeMap.set(providerId, structuredClone(entry));
			},
			async delete(providerId: string) {
				storeMap.delete(providerId);
			},
		};

		let discoverCalls = 0;
		const bin = "/fake/bin/claude";
		const source = resolveBinarySourceTag(bin);
		let clock = 5_000_000;

		const coldProvider = createSubscriptionProvider({
			id: CLAUDE_PROVIDER_ID,
			name: "Claude Code",
			api: CLAUDE_API,
			baseUrl: CLAUDE_BASE_URL,
			authName: "Claude Code CLI subscription",
			authApiKey: "claude-code-subscription",
			resolveBinary: () => bin,
			discover: async () => {
				discoverCalls++;
				return {
					models: [makeModel("claude-haiku-5-5"), makeModel("claude-opus-5-5")],
					defaultModelId: "claude-opus-5-5",
				};
			},
			streamSimple: (() => {
				throw new Error("not used");
			}) as any,
			initialCatalog: {
				models: [makeModel("claude-haiku-5-5"), makeModel("claude-opus-5-5")],
				defaultModelId: "claude-opus-5-5",
			},
			initialSource: source,
			refreshTtlMs: 60_000,
			now: () => clock,
		});

		const models = createModels({ modelsStore });
		models.setProvider(coldProvider);

		// Phase 1 offline refresh persists initialCatalog + defaultModelId.
		const r1 = await models.refresh({ allowNetwork: false });
		assert.equal(r1.errors.size, 0);
		assert.equal(coldProvider.getDefaultModelId!(), "claude-opus-5-5");

		// Two-phase online refresh within TTL must keep defaultModelId intact without probing.
		clock += 10_000;
		const r2 = await models.refresh({ allowNetwork: true });
		assert.equal(r2.errors.size, 0);
		assert.equal(discoverCalls, 0);
		assert.equal(coldProvider.getDefaultModelId!(), "claude-opus-5-5");

		// Warm-start hydration from disk models-store.json recovers the exact non-first defaultModelId.
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-model-store-"));
		const storePath = path.join(tmpRoot, "models-store.json");
		try {
			fs.writeFileSync(
				storePath,
				JSON.stringify({ [CLAUDE_PROVIDER_ID]: storeMap.get(CLAUDE_PROVIDER_ID) }),
			);
			const snapshot = readPersistedCatalog(CLAUDE_PROVIDER_ID, CLAUDE_API, storePath);
			assert.ok(snapshot);
			assert.equal(snapshot.catalog.defaultModelId, "claude-opus-5-5");

			const warmProvider = createSubscriptionProvider({
				id: CLAUDE_PROVIDER_ID,
				name: "Claude Code",
				api: CLAUDE_API,
				baseUrl: CLAUDE_BASE_URL,
				authName: "Claude Code CLI subscription",
				authApiKey: "claude-code-subscription",
				resolveBinary: () => bin,
				discover: async () => {
					discoverCalls++;
					throw new Error("should not probe within TTL");
				},
				streamSimple: (() => {
					throw new Error("not used");
				}) as any,
				initialCatalog: snapshot.catalog,
				initialSource: snapshot.source,
				initialCheckedAt: snapshot.checkedAt,
				initialPersisted: true,
				refreshTtlMs: 60_000,
				now: () => clock,
			});

			const warmModels = createModels({ modelsStore });
			warmModels.setProvider(warmProvider);
			assert.equal(warmProvider.getDefaultModelId!(), "claude-opus-5-5");

			await warmModels.refresh({ allowNetwork: false });
			assert.equal(warmProvider.getDefaultModelId!(), "claude-opus-5-5");

			await warmModels.refresh({ allowNetwork: true });
			assert.equal(discoverCalls, 0);
			assert.equal(warmProvider.getDefaultModelId!(), "claude-opus-5-5");
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});

describe("subprocess model discovery probes", () => {
	it("discovers models from a fake agy acp subprocess", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-discover-test-"));
		const fakeAgy = path.join(tmpRoot, "fake-agy.mjs");
		fs.writeFileSync(
			fakeAgy,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				sessionId: "sess-1",
				models: {
					currentModelId: "gemini-5-next-high",
					availableModels: [
						{ modelId: "gemini-5-next-low", name: "Gemini Next (Low)" },
						{ modelId: "gemini-5-next-high", name: "Gemini Next (High)" }
					]
				}
			}
		}));
	}
});
`,
		);
		try {
			const catalog = await discoverAgyModels(fakeAgy);
			assert.equal(catalog.defaultModelId, "gemini-5-next");
			assert.deepEqual(
				catalog.models.map((m) => [m.id, m.contextWindow, m.maxTokens]),
				[["gemini-5-next", 1_048_576, 65_536]],
			);
			assert.deepEqual(catalog.models[0]!.thinkingLevelMap, {
				off: null,
				minimal: null,
				low: "low",
				medium: null,
				high: "high",
				xhigh: null,
				max: null,
			});
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("discovers models from a fake claude initialize subprocess", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-discover-test-"));
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`
import readline from "node:readline";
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
							resolvedModel: "claude-opus-5-6",
							description: "Use the default model",
							supportsEffort: true,
							supportedEffortLevels: ["low", "medium", "high", "max"],
							supportsThinkingOff: false
						},
						{
							value: "opus",
							resolvedModel: "claude-opus-5-6",
							description: "Opus 5.6 · Next flagship",
							supportsEffort: true,
							supportedEffortLevels: ["low", "medium", "high", "max"],
							supportsThinkingOff: false
						}
					]
				}
			}
		}));
	}
});
`,
		);
		try {
			const catalog = await discoverClaudeModels(fakeClaude);
			assert.equal(catalog.defaultModelId, "claude-opus-5-6");
			assert.deepEqual(
				catalog.models.map((m) => [m.id, m.name, m.contextWindow, m.maxTokens]),
				[["claude-opus-5-6", "Claude Opus 5.6", 1_000_000, 128_000]],
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("rejects empty model lists from agy and claude discovery probes", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-empty-discover-test-"));
		const emptyAgy = path.join(tmpRoot, "empty-agy.mjs");
		const emptyClaude = path.join(tmpRoot, "empty-claude.mjs");
		fs.writeFileSync(
			emptyAgy,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s", models: { availableModels: [] } } }));
	}
});
`,
		);
		fs.writeFileSync(
			emptyClaude,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
		console.log(JSON.stringify({
			type: "control_response",
			response: { subtype: "success", request_id: msg.request_id, response: { models: [] } }
		}));
	}
});
`,
		);
		try {
			await assert.rejects(() => discoverAgyModels(emptyAgy), /returned no models/i);
			await assert.rejects(() => discoverClaudeModels(emptyClaude), /returned no models/i);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("cleans up discoverAgyModels sandboxDir when spawn fails synchronously", async () => {
		const listDiscoverDirs = () =>
			fs
				.readdirSync(os.tmpdir())
				.filter((name) => name.startsWith("pi-agy-acp-discover-"));
		const before = new Set(listDiscoverDirs());

		await assert.rejects(() => discoverAgyModels("/invalid/path/\0/agy"));

		const leaked = listDiscoverDirs().filter((name) => !before.has(name));
		assert.deepEqual(leaked, []);
	});

	it("shares a single total timeoutMs deadline across initialize and session/new in discoverAgyModels", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-deadline-test-"));
		const slowAgy = path.join(tmpRoot, "slow-agy.mjs");
		fs.writeFileSync(
			slowAgy,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		setTimeout(() => {
			console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
		}, 120);
	} else if (msg.method === "session/new") {
		setTimeout(() => {
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: "s",
					models: { availableModels: [{ modelId: "gemini-5-next-high", name: "Gemini Next (High)" }] }
				}
			}));
		}, 150);
	}
});
`,
		);
		try {
			const started = Date.now();
			await assert.rejects(
				() => discoverAgyModels(slowAgy, undefined, { timeoutMs: 200 }),
				/session\/new timed out after 200ms/,
			);
			const elapsed = Date.now() - started;
			// Total probe elapsed time must honor the single 200ms deadline rather than 2 * 200ms (400ms).
			assert.ok(elapsed < 340, `expected elapsed < 340ms for single 200ms deadline, got ${elapsed}ms`);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("ignores non-object JSON stdout lines in agy and claude discovery probes", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-primitive-stdout-test-"));
		const noisyAgy = path.join(tmpRoot, "noisy-agy.mjs");
		const noisyClaude = path.join(tmpRoot, "noisy-claude.mjs");
		fs.writeFileSync(
			noisyAgy,
			`
import readline from "node:readline";
console.log("null");
console.log("42");
console.log('"banner"');
console.log("true");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log("null");
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				sessionId: "s",
				models: { availableModels: [{ modelId: "gemini-5-next-high", name: "Gemini Next (High)" }] }
			}
		}));
	}
});
`,
		);
		fs.writeFileSync(
			noisyClaude,
			`
import readline from "node:readline";
console.log("null");
console.log("123");
console.log('"starting"');
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
		console.log("null");
		console.log(JSON.stringify({
			type: "control_response",
			response: {
				subtype: "success",
				request_id: msg.request_id,
				response: {
					models: [
						{
							value: "default",
							resolvedModel: "claude-opus-5-6",
							description: "Opus 5.6",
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
		);
		try {
			const agyCatalog = await discoverAgyModels(noisyAgy);
			assert.deepEqual(
				agyCatalog.models.map((m) => m.id),
				["gemini-5-next"],
			);
			const claudeCatalog = await discoverClaudeModels(noisyClaude);
			assert.deepEqual(
				claudeCatalog.models.map((m) => m.id),
				["claude-opus-5-6"],
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("removes AbortSignal abort listener when discoverAgyModels times out", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-signal-cleanup-"));
		const hangingAgy = path.join(tmpRoot, "hanging-agy.mjs");
		fs.writeFileSync(hangingAgy, "setInterval(() => {}, 10_000);\n");
		const controller = new AbortController();
		try {
			await assert.rejects(
				() => discoverAgyModels(hangingAgy, controller.signal, { timeoutMs: 80 }),
				/timed out after 80ms/,
			);
			assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("handles server-initiated JSON-RPC requests without mistaking them for initialize/session/new responses", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-server-req-test-"));
		const chattyAgy = path.join(tmpRoot, "chatty-agy.mjs");
		const repliesFile = path.join(tmpRoot, "replies.json");
		fs.writeFileSync(
			chattyAgy,
			`
import fs from "node:fs";
import readline from "node:readline";
const replies = [];
let sessionNewReqId = null;
const maybeRespondSessionNew = () => {
	if (replies.length === 2 && sessionNewReqId !== null) {
		fs.writeFileSync(${JSON.stringify(repliesFile)}, JSON.stringify(replies));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: sessionNewReqId,
			result: {
				sessionId: "s",
				models: { availableModels: [{ modelId: "gemini-5-next-high", name: "Gemini Next (High)" }] }
			}
		}));
		sessionNewReqId = null;
	}
};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		// Emit a server-initiated JSON-RPC request colliding with id=1 before responding.
		console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/request_permission", params: {} }));
		console.log(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "custom/ping", params: {} }));
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
	} else if (msg.method === "session/new") {
		sessionNewReqId = msg.id;
		maybeRespondSessionNew();
	} else if (msg.id === 1 || msg.id === 99) {
		replies.push(msg);
		maybeRespondSessionNew();
	}
});
`,
		);
		try {
			const catalog = await discoverAgyModels(chattyAgy);
			assert.deepEqual(
				catalog.models.map((m) => m.id),
				["gemini-5-next"],
			);
			const replies = JSON.parse(fs.readFileSync(repliesFile, "utf8")) as any[];
			const permReply = replies.find((r) => r.id === 1);
			const unknownReply = replies.find((r) => r.id === 99);
			assert.deepEqual(permReply?.result, { outcome: { outcome: "cancelled" } });
			assert.equal(unknownReply?.error?.code, -32601);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
