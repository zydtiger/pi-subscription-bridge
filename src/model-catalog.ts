import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	Api,
	Model,
	Provider,
	RefreshModelsContext,
	SimpleStreamOptions,
	ThinkingLevelMap,
	TranscriptContext,
} from "@earendil-works/pi-ai";

export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const DEFAULT_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;
const CATALOG_SOURCE_SCHEMA = "v1";
const DEFAULT_MODEL_ETAG_PREFIX = "default:";

const ORDERED_EFFORT_TIERS = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export type EffortTier = (typeof ORDERED_EFFORT_TIERS)[number];

const EFFORT_TIER_SET = new Set<string>(ORDERED_EFFORT_TIERS);
const EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_SUFFIX_RE = /\s*\((?:minimal|low|medium|high|xhigh|extra|max)\)\s*$/i;

export interface FamilyModelMetadata {
	contextWindow: number;
	maxTokens: number;
}

export interface DiscoveredCatalog {
	models: Model<Api>[];
	defaultModelId?: string;
}

export interface CatalogBuildOptions {
	providerId: string;
	api: Api;
	baseUrl: string;
}

function isLegacyClaudeModel(normalizedId: string): boolean {
	if (/^claude-3(?:[-.]|$)/.test(normalizedId)) {
		return true;
	}
	const v4 = normalizedId.match(/^claude-[a-z]+-4(?:[-.](\d+))?(?:[-.]|$)/);
	if (v4) {
		const minor = v4[1];
		if (minor === undefined) return true;
		if (minor.length >= 4) return true;
		return Number(minor) <= 5;
	}
	return false;
}

/**
 * Resolves fallback contextWindow and maxTokens by model family rather than
 * hardcoding individual versioned model IDs. Callers can still override any
 * model's metadata via Pi's `models.json` `modelOverrides`.
 */
export function resolveFamilyModelMetadata(
	modelId: string,
	rawHint?: string,
): FamilyModelMetadata {
	const id = modelId.trim().toLowerCase();
	const hint = (rawHint ?? "").trim().toLowerCase();
	const explicitOneMillion = hint.includes("[1m]") || id.includes("[1m]");

	if (id.startsWith("gemini-")) {
		return { contextWindow: 1_048_576, maxTokens: 65_536 };
	}

	if (id.startsWith("claude-")) {
		if (!explicitOneMillion && isLegacyClaudeModel(id)) {
			return { contextWindow: 200_000, maxTokens: 64_000 };
		}
		return { contextWindow: 1_000_000, maxTokens: 128_000 };
	}

	if (explicitOneMillion) {
		return { contextWindow: 1_000_000, maxTokens: 64_000 };
	}

	return { contextWindow: 200_000, maxTokens: 64_000 };
}

export function buildThinkingLevelMap(
	supportedTiers: Iterable<string>,
	supportsThinkingOff = false,
): ThinkingLevelMap {
	const tiers = new Set<string>();
	for (const tier of supportedTiers) {
		const normalized = tier.trim().toLowerCase();
		if (EFFORT_TIER_SET.has(normalized)) {
			tiers.add(normalized);
		}
	}

	return {
		off: supportsThinkingOff ? "off" : null,
		minimal: tiers.has("minimal") ? "minimal" : null,
		low: tiers.has("low") ? "low" : null,
		medium: tiers.has("medium") ? "medium" : null,
		high: tiers.has("high") ? "high" : null,
		xhigh: tiers.has("xhigh") ? "xhigh" : null,
		max: tiers.has("max") ? "max" : null,
	};
}

export function extractSupportedEffortTiers(
	thinkingLevelMap?: ThinkingLevelMap,
): EffortTier[] {
	if (!thinkingLevelMap) return [];
	const tiers: EffortTier[] = [];
	for (const level of ORDERED_EFFORT_TIERS) {
		const mapped = thinkingLevelMap[level];
		if (typeof mapped === "string" && EFFORT_TIER_SET.has(mapped)) {
			if (!tiers.includes(mapped as EffortTier)) {
				tiers.push(mapped as EffortTier);
			}
		}
	}
	return tiers;
}

function formatModelIdAsName(modelId: string): string {
	const parts = modelId.split("-").filter(Boolean);
	const formatted: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		const prev = formatted[formatted.length - 1];
		if (/^\d+$/.test(part) && prev && /^\d+(?:\.\d+)*$/.test(prev)) {
			formatted[formatted.length - 1] = `${prev}.${part}`;
		} else if (/^\d+$/.test(part)) {
			formatted.push(part);
		} else {
			formatted.push(part.charAt(0).toUpperCase() + part.slice(1));
		}
	}
	return formatted.join(" ") || modelId;
}

function stripEffortDisplaySuffix(name: string): string {
	return name.replace(DISPLAY_EFFORT_SUFFIX_RE, "").trim() || name.trim();
}

export function normalizeAgyCatalog(
	sessionNewResult: unknown,
	options: CatalogBuildOptions,
): DiscoveredCatalog {
	const result =
		sessionNewResult && typeof sessionNewResult === "object"
			? (sessionNewResult as Record<string, unknown>)
			: {};

	const modelsSection =
		result.models && typeof result.models === "object"
			? (result.models as Record<string, unknown>)
			: {};
	const rawAvailable = Array.isArray(modelsSection.availableModels)
		? modelsSection.availableModels
		: [];

	const rawConfigOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
	const modelConfigOption = rawConfigOptions.find((opt): opt is Record<string, unknown> => {
		if (!opt || typeof opt !== "object") return false;
		const rec = opt as Record<string, unknown>;
		return rec.category === "model" || rec.id === "model";
	});

	const canonicalOrder: string[] = [];
	const canonicalNames = new Map<string, string>();
	if (modelConfigOption && Array.isArray(modelConfigOption.options)) {
		for (const item of modelConfigOption.options) {
			if (!item || typeof item !== "object") continue;
			const value = String((item as Record<string, unknown>).value ?? "").trim();
			if (!value || canonicalNames.has(value)) continue;
			const name = String((item as Record<string, unknown>).name ?? "").trim();
			canonicalOrder.push(value);
			canonicalNames.set(value, name || formatModelIdAsName(value));
		}
	}

	interface AgyGroupedModel {
		id: string;
		name: string;
		tiers: Set<EffortTier>;
	}

	const grouped = new Map<string, AgyGroupedModel>();
	const discoveredOrder: string[] = [];

	const ensureEntry = (id: string, fallbackName?: string): AgyGroupedModel => {
		let entry = grouped.get(id);
		if (!entry) {
			const preferredName =
				canonicalNames.get(id) ||
				(fallbackName ? stripEffortDisplaySuffix(fallbackName) : "") ||
				formatModelIdAsName(id);
			entry = { id, name: preferredName, tiers: new Set<EffortTier>() };
			grouped.set(id, entry);
			discoveredOrder.push(id);
		}
		return entry;
	};

	for (const raw of rawAvailable) {
		if (!raw || typeof raw !== "object") continue;
		const modelId = String((raw as Record<string, unknown>).modelId ?? "").trim();
		if (!modelId) continue;
		const rawName = String((raw as Record<string, unknown>).name ?? "").trim();

		if (canonicalNames.has(modelId)) {
			ensureEntry(modelId, rawName);
			continue;
		}

		const suffixMatch = modelId.match(EFFORT_SUFFIX_RE);
		if (suffixMatch) {
			const baseId = suffixMatch[1]!;
			const tier = suffixMatch[2]!.toLowerCase() as EffortTier;
			const entry = ensureEntry(baseId, rawName);
			entry.tiers.add(tier);
			continue;
		}

		ensureEntry(modelId, rawName);
	}

	if (grouped.size === 0 && canonicalOrder.length > 0) {
		for (const id of canonicalOrder) {
			ensureEntry(id, canonicalNames.get(id));
		}
	}

	const orderedIds: string[] = [];
	const seen = new Set<string>();
	for (const id of canonicalOrder) {
		if (grouped.has(id) && !seen.has(id)) {
			orderedIds.push(id);
			seen.add(id);
		}
	}
	for (const id of discoveredOrder) {
		if (!seen.has(id)) {
			orderedIds.push(id);
			seen.add(id);
		}
	}

	const models: Model<Api>[] = orderedIds.map((id) => {
		const entry = grouped.get(id)!;
		const { contextWindow, maxTokens } = resolveFamilyModelMetadata(id);
		const hasTiers = entry.tiers.size > 0;
		const model: Model<Api> = {
			id,
			name: entry.name,
			api: options.api,
			provider: options.providerId,
			baseUrl: options.baseUrl,
			reasoning: hasTiers,
			input: ["text"],
			cost: { ...ZERO_COST },
			contextWindow,
			maxTokens,
			...(hasTiers ? { thinkingLevelMap: buildThinkingLevelMap(entry.tiers, false) } : {}),
		};
		return model;
	});

	let defaultModelId: string | undefined;
	const configCurrent =
		typeof modelConfigOption?.currentValue === "string"
			? modelConfigOption.currentValue.trim()
			: "";
	if (configCurrent && grouped.has(configCurrent)) {
		defaultModelId = configCurrent;
	} else {
		const currentModelId =
			typeof modelsSection.currentModelId === "string"
				? modelsSection.currentModelId.trim()
				: "";
		if (currentModelId) {
			if (grouped.has(currentModelId)) {
				defaultModelId = currentModelId;
			} else {
				const match = currentModelId.match(EFFORT_SUFFIX_RE);
				if (match && grouped.has(match[1]!)) {
					defaultModelId = match[1]!;
				}
			}
		}
	}
	if (!defaultModelId && models.length > 0) {
		defaultModelId = models[0]!.id;
	}

	return { models, defaultModelId };
}

interface RawClaudeModelEntry {
	value?: unknown;
	resolvedModel?: unknown;
	displayName?: unknown;
	description?: unknown;
	supportsEffort?: unknown;
	supportedEffortLevels?: unknown;
	supportsAdaptiveThinking?: unknown;
	supportsThinkingOff?: unknown;
}

function formatClaudeDisplayName(modelId: string, entry: RawClaudeModelEntry): string {
	const value = typeof entry.value === "string" ? entry.value.trim().toLowerCase() : "";
	const description = typeof entry.description === "string" ? entry.description.trim() : "";
	if (value !== "default" && description) {
		const lead = description.split("·")[0]?.trim() ?? "";
		if (lead && !/^use the default/i.test(lead)) {
			if (/^claude\b/i.test(lead)) return lead;
			if (modelId.toLowerCase().startsWith("claude-")) {
				return `Claude ${lead}`;
			}
			return lead;
		}
	}
	return formatModelIdAsName(modelId);
}

export function normalizeClaudeCatalog(
	initResponse: unknown,
	options: CatalogBuildOptions,
): DiscoveredCatalog {
	let rawList: unknown[] = [];
	if (Array.isArray(initResponse)) {
		rawList = initResponse;
	} else if (initResponse && typeof initResponse === "object") {
		const rec = initResponse as Record<string, unknown>;
		if (Array.isArray(rec.models)) {
			rawList = rec.models;
		} else if (rec.response && typeof rec.response === "object") {
			const outer = rec.response as Record<string, unknown>;
			if (outer.response && typeof outer.response === "object") {
				const inner = outer.response as Record<string, unknown>;
				if (Array.isArray(inner.models)) {
					rawList = inner.models;
				}
			}
		}
	}

	let defaultModelId: string | undefined;
	const entriesById = new Map<string, { entry: RawClaudeModelEntry; fromDefault: boolean }>();
	const order: string[] = [];

	for (const item of rawList) {
		if (!item || typeof item !== "object") continue;
		const entry = item as RawClaudeModelEntry;
		const rawValue = typeof entry.value === "string" ? entry.value.trim() : "";
		const isDefault = rawValue.toLowerCase() === "default";

		let exactId =
			typeof entry.resolvedModel === "string" ? entry.resolvedModel.trim() : "";
		if (!exactId && rawValue && !isDefault && /^claude-/i.test(rawValue)) {
			exactId = rawValue.replace(/\[[^\]]+\]$/g, "").trim();
		}
		if (!exactId) continue;

		if (isDefault && !defaultModelId) {
			defaultModelId = exactId;
		}

		const existing = entriesById.get(exactId);
		if (!existing) {
			entriesById.set(exactId, { entry, fromDefault: isDefault });
			order.push(exactId);
		} else if (existing.fromDefault && !isDefault) {
			entriesById.set(exactId, { entry, fromDefault: false });
		}
	}

	const models: Model<Api>[] = order.map((id) => {
		const { entry } = entriesById.get(id)!;
		const rawValue = typeof entry.value === "string" ? entry.value.trim() : undefined;
		const { contextWindow, maxTokens } = resolveFamilyModelMetadata(id, rawValue);
		const rawLevels = Array.isArray(entry.supportedEffortLevels)
			? entry.supportedEffortLevels.filter((v): v is string => typeof v === "string")
			: [];
		const effortMap = rawLevels.length > 0 ? buildThinkingLevelMap(rawLevels, false) : undefined;
		const hasEffortTiers =
			effortMap !== undefined && extractSupportedEffortTiers(effortMap).length > 0;
		const reasoning = Boolean(
			entry.supportsEffort === true ||
				entry.supportsAdaptiveThinking === true ||
				hasEffortTiers,
		);

		const model: Model<Api> = {
			id,
			name: formatClaudeDisplayName(id, entry),
			api: options.api,
			provider: options.providerId,
			baseUrl: options.baseUrl,
			reasoning,
			input: ["text"],
			cost: { ...ZERO_COST },
			contextWindow,
			maxTokens,
			...(hasEffortTiers ? { thinkingLevelMap: effortMap } : {}),
		};
		return model;
	});

	if (!defaultModelId && models.length > 0) {
		defaultModelId = models[0]!.id;
	}

	return { models, defaultModelId };
}

export function isOfflineEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_OFFLINE?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "yes";
}

function encodeDefaultModelEtag(defaultModelId: string): string {
	return `${DEFAULT_MODEL_ETAG_PREFIX}${defaultModelId}`;
}

function decodeDefaultModelEtag(etag: unknown): string | undefined {
	if (typeof etag !== "string" || !etag.startsWith(DEFAULT_MODEL_ETAG_PREFIX)) {
		return undefined;
	}
	const decoded = etag.slice(DEFAULT_MODEL_ETAG_PREFIX.length).trim();
	return decoded || undefined;
}

function resolveRestoredDefaultModelId(
	restored: readonly Model<Api>[],
	storedEtag: unknown,
	currentDefaultModelId?: string,
): string | undefined {
	const fromEtag = decodeDefaultModelEtag(storedEtag);
	if (fromEtag && restored.some((m) => m.id === fromEtag)) {
		return fromEtag;
	}
	if (currentDefaultModelId && restored.some((m) => m.id === currentDefaultModelId)) {
		return currentDefaultModelId;
	}
	return restored[0]?.id;
}

export function resolveBinarySourceTag(binaryPath: string): string {
	try {
		return `${CATALOG_SOURCE_SCHEMA}:${fs.realpathSync(binaryPath)}`;
	} catch {
		return `${CATALOG_SOURCE_SCHEMA}:${binaryPath}`;
	}
}

export function resolveModelsStorePath(env: NodeJS.ProcessEnv = process.env): string {
	const rawDir = env.PI_CODING_AGENT_DIR?.trim();
	const agentDir = rawDir
		? rawDir === "~"
			? os.homedir()
			: rawDir.startsWith("~/")
				? path.join(os.homedir(), rawDir.slice(2))
				: rawDir
		: path.join(os.homedir(), ".pi", "agent");
	return path.join(agentDir, "models-store.json");
}

export interface PersistedCatalogSnapshot {
	catalog: DiscoveredCatalog;
	source?: string;
	checkedAt?: number;
}

export function isPersistedCatalogFresh(
	snapshot: PersistedCatalogSnapshot | undefined,
	binaryPath: string,
	ttlMs = DEFAULT_REFRESH_TTL_MS,
	now: number = Date.now(),
): boolean {
	if (!snapshot || snapshot.catalog.models.length === 0) return false;
	if (snapshot.checkedAt === undefined) return false;
	if (now - snapshot.checkedAt >= ttlMs) return false;
	return snapshot.source === resolveBinarySourceTag(binaryPath);
}

export function readPersistedCatalog(
	providerId: string,
	api: Api,
	storePath = resolveModelsStorePath(),
): PersistedCatalogSnapshot | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(storePath, "utf8")) as Record<string, unknown>;
		const entry = parsed?.[providerId];
		if (!entry || typeof entry !== "object") return undefined;
		const rec = entry as Record<string, unknown>;
		if (!Array.isArray(rec.models)) return undefined;
		const models = rec.models.filter(
			(model): model is Model<Api> =>
				Boolean(model) &&
				typeof model === "object" &&
				((model as Record<string, unknown>).type === undefined ||
					(model as Record<string, unknown>).type === "chat") &&
				(model as Record<string, unknown>).provider === providerId &&
				(model as Record<string, unknown>).api === api,
		);
		if (models.length === 0) return undefined;
		const defaultModelId = resolveRestoredDefaultModelId(models, rec.etag);
		return {
			catalog: { models, ...(defaultModelId ? { defaultModelId } : {}) },
			source: typeof rec.source === "string" ? rec.source : undefined,
			checkedAt: typeof rec.checkedAt === "number" ? rec.checkedAt : undefined,
		};
	} catch {
		return undefined;
	}
}

export interface SubscriptionProviderOptions {
	id: string;
	name: string;
	api: Api;
	baseUrl: string;
	authName: string;
	authApiKey: string;
	resolveBinary: () => string | null;
	discover: (binaryPath: string, signal: AbortSignal) => Promise<DiscoveredCatalog>;
	streamSimple: (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => ReturnType<Provider<Api>["streamSimple"]>;
	initialCatalog?: DiscoveredCatalog;
	initialSource?: string;
	initialCheckedAt?: number;
	initialPersisted?: boolean;
	refreshTtlMs?: number;
	now?: () => number;
}

export function createSubscriptionProvider(
	options: SubscriptionProviderOptions,
): Provider<Api> {
	const refreshTtlMs = options.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS;
	const now = options.now ?? Date.now;

	let dynamicModels: Model<Api>[] = options.initialCatalog
		? [...options.initialCatalog.models]
		: [];
	let defaultModelId: string | undefined = options.initialCatalog?.defaultModelId;
	let initialPersistPending = dynamicModels.length > 0 && options.initialPersisted !== true;
	let currentSource: string | undefined = options.initialSource;
	let initialCheckedAt =
		options.initialCheckedAt ?? (dynamicModels.length > 0 ? now() : undefined);

	return {
		id: options.id,
		name: options.name,
		baseUrl: options.baseUrl,
		auth: {
			apiKey: {
				name: options.authName,
				check: async () => {
					const bin = options.resolveBinary();
					return bin ? { type: "api_key", source: `CLI (${bin})` } : undefined;
				},
				resolve: async () => {
					const bin = options.resolveBinary();
					if (!bin) return undefined;
					return {
						auth: { apiKey: options.authApiKey },
						source: `CLI (${bin})`,
					};
				},
			},
		},
		getModels: () => dynamicModels,
		getAllModels: () => dynamicModels,
		getDefaultModelId: () => defaultModelId,
		refreshModelsAuth: "configured",
		refreshModels: async (context: RefreshModelsContext) => {
			const stored = context.stored;
			const restored = (stored?.models ?? []).filter(
				(model): model is Model<Api> =>
					(model.type === undefined || model.type === "chat") &&
					model.provider === options.id &&
					model.api === options.api,
			);

			const persistedBootstrapThisCall = initialPersistPending && dynamicModels.length > 0;
			let published: boolean;
			if (persistedBootstrapThisCall) {
				const bin = options.resolveBinary();
				const source = currentSource ?? (bin ? resolveBinarySourceTag(bin) : undefined);
				const checkedAt = initialCheckedAt ?? now();
				published = await context.publish({
					persist: {
						models: dynamicModels,
						checkedAt,
						...(source ? { source } : {}),
						...(defaultModelId ? { etag: encodeDefaultModelEtag(defaultModelId) } : {}),
					},
					update: () => {
						initialPersistPending = false;
						currentSource = source;
						initialCheckedAt = checkedAt;
					},
				});
			} else if (restored.length > 0) {
				const restoredDefault = resolveRestoredDefaultModelId(
					restored,
					stored?.etag,
					defaultModelId,
				);
				published = await context.publish({
					update: () => {
						dynamicModels = restored;
						defaultModelId = restoredDefault;
						currentSource = stored?.source ?? currentSource;
						initialPersistPending = false;
					},
				});
			} else {
				published = await context.publish({});
			}

			if (!published || !context.allowNetwork || context.signal.aborted) return;

			const bin = options.resolveBinary();
			if (!bin) return;
			const source = resolveBinarySourceTag(bin);
			const storedFresh =
				restored.length > 0 &&
				stored?.source === source &&
				stored.checkedAt !== undefined &&
				now() - stored.checkedAt < refreshTtlMs;
			const bootstrapFresh =
				(restored.length === 0 || persistedBootstrapThisCall) &&
				dynamicModels.length > 0 &&
				currentSource === source &&
				initialCheckedAt !== undefined &&
				now() - initialCheckedAt < refreshTtlMs;

			if (!context.force && (storedFresh || bootstrapFresh)) {
				return;
			}

			const discovered = await options.discover(bin, context.signal);
			if (context.signal.aborted) return;
			if (discovered.models.length === 0) {
				throw new Error(`Model discovery returned no models for ${options.id}`);
			}

			const checkedAt = now();
			await context.publish({
				persist: {
					models: discovered.models,
					checkedAt,
					source,
					...(discovered.defaultModelId
						? { etag: encodeDefaultModelEtag(discovered.defaultModelId) }
						: {}),
				},
				update: () => {
					dynamicModels = [...discovered.models];
					defaultModelId = discovered.defaultModelId;
					currentSource = source;
					initialPersistPending = false;
					initialCheckedAt = checkedAt;
				},
			});
		},
		chatApis: [options.api],
		stream: (model, context, streamOptions) =>
			options.streamSimple(model, context, streamOptions as SimpleStreamOptions),
		streamSimple: (model, context, streamOptions) =>
			options.streamSimple(model, context, streamOptions),
	};
}
