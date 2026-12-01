/**
 * Handler-level contract tests: the extension is driven through the same events
 * pi emits, so the wiring (not just the pure schedule maths) is covered.
 *
 * The configs below cover every hour of the day, which keeps the multiplicand
 * deterministic without freezing the clock. The boundary-timer tests do freeze
 * it, because the instant a window turns over is the behavior under test.
 */

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanupSessionResources, type AssistantMessage } from "@earendil-works/pi-ai";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models";
import { XIAOMI_MODELS } from "@earendil-works/pi-ai/providers/xiaomi.models";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import peakHours, {
	COMMAND_PEAK_HOURS,
	type ModelRate,
	RATE_UNIT,
	type RateCard,
	STATUS_KEY,
	STATUS_OFF_PEAK,
	STATUS_PEAK,
} from "../extensions/index.ts";
import { OBSERVE_USAGE, USAGE_OBSERVER_READY, type UsageRequest } from "../extensions/request-pricing.ts";

test("describes a schedule with no windows as the outside rate all day", async () => {
	const path = configPath();
	writeFileSync(path, JSON.stringify({
		schedules: [{ windows: [], outside: 0.5, days: ["mon"], providers: ["fixture"], models: ["*"], multiplier: 1 }],
	}));
	const h = harness(path);
	h.select({ provider: "fixture", id: "fixture", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } });
	await h.emit("session_start");
	await h.command("status");
	expect(h.notes.at(-1)).toContain("×0.5 always");
	expect(h.notes.at(-1)).not.toContain("×1 always");
});

// Published direct rate cards: https://api-docs.deepseek.com/quick_start/pricing
test.each([
	{ model: DEEPSEEK_MODELS["deepseek-flash"], peak: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 } },
	{ model: DEEPSEEK_MODELS["deepseek-v4-pro"], peak: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 } },
])("defaults match published direct prices for $model.id", async ({ model, peak }) => {
	expect(model.cost).toEqual(peak);
	const h = harness(configPath());
	h.select(model);
	for (const [hour, factor] of [["02", 1], ["05", 0.5]] as const) {
		setSystemTime(new Date(`2026-09-15T${hour}:00:00Z`));
		await h.emit("session_start");
		const message = assistantMessage({
			model: model.id,
			usage: { cacheRead: 1_000_000, totalTokens: 3_000_000, cost: { ...model.cost, total: model.cost.input + model.cost.output + model.cost.cacheRead } },
		});
		const replacement = await h.emit<{ message: AssistantMessage }>("message_end", { message });
		const usage = (replacement?.message ?? message).usage;
		expect(usage.cost).toEqual({
			input: peak.input * factor,
			output: peak.output * factor,
			cacheRead: peak.cacheRead * factor,
			cacheWrite: 0,
			total: (peak.input + peak.output + peak.cacheRead) * factor,
		});
		expect(usage.input).toBe(1_000_000);
		expect(usage.output).toBe(1_000_000);
		expect(usage.cacheRead).toBe(1_000_000);
		expect(usage.totalTokens).toBe(3_000_000);
	}
});

test.each([
	OPENROUTER_MODELS["deepseek/deepseek-v4.1-flash"],
	// Pi 1.2 can personalize the catalog with /models/user prices. Never infer
	// this reseller's bill from direct DeepSeek's schedule or bundled prices.
	{ ...OPENROUTER_MODELS["deepseek/deepseek-v4.1-flash"], cost: { input: 0.045, output: 0.891, cacheRead: 0.0054, cacheWrite: 0 } },
	XIAOMI_MODELS["mimo-v2.6-pro"],
])("defaults leave reseller and ordinary API prices untouched for $provider/$id", async model => {
	const h = harness(configPath());
	h.select(model);
	for (const hour of ["02", "05", "17"]) {
		setSystemTime(new Date(`2026-09-15T${hour}:00:00Z`));
		await h.emit("session_start");
		const message = assistantMessage({
			provider: model.provider,
			model: model.id,
			usage: { cost: { ...model.cost, total: model.cost.input + model.cost.output + model.cost.cacheRead } },
		});
		const original = structuredClone(message);
		expect(await h.emit("message_end", { message })).toBeUndefined();
		expect(message).toEqual(original);
		expect(h.status()).toBeUndefined();
	}
});

const FLASH = DEEPSEEK_MODELS["deepseek-flash"];
const DEEPSEEK_OVERRIDES = [
	{ name: "base URL", model: { ...FLASH, baseUrl: "https://gateway.example/deepseek" } },
	{ name: "API", model: { ...FLASH, api: "anthropic-messages" as const } },
	{ name: "peak rate", model: { ...FLASH, cost: { ...FLASH.cost, cacheRead: 0.003 } } },
];

test.each(DEEPSEEK_OVERRIDES)("default ignores a same-ID $name override in the footer and both pricing paths", async ({ model }) => {
	setSystemTime(new Date("2026-09-15T05:00:00Z"));
	const path = configPath();
	// A successful toggle or malformed schedule field is not explicit pricing.
	write(path, { active: true, outside: "0.5" });
	const h = harness(path, { available: [FLASH] });
	h.select(model);
	const server = companion(h);
	await h.emit("session_start");
	expect(server.requests.map((request) => request.model)).toEqual([FLASH]);
	expect(h.status()).toBeUndefined();
	await h.command("status");
	expect(h.notes.at(-1)).toContain(`not applied to deepseek/${model.id}`);

	const message = assistantMessage({ api: model.api, usage: {
		cacheRead: 1_000_000,
		cost: { ...model.cost, total: model.cost.input + model.cost.output + model.cost.cacheRead },
	} });
	const original = structuredClone(message);
	expect(await h.emit("message_end", { message })).toBeUndefined();
	server.leases[0]!.request.priceFor({ provider: model.provider, id: model.id })(message.timestamp, message.usage);
	expect(await h.emit("message_end", { message })).toBeUndefined();
	expect(message).toEqual(original);

	// The same lease can observe an actual target different from the currently
	// selected model. A verified no-op must not be overwritten by fallback.
	h.select(FLASH);
	server.leases[0]!.request.priceFor(model)(message.timestamp, message.usage);
	expect(await h.emit("message_end", { message })).toBeUndefined();
	expect(message).toEqual(original);
});

test("legacy key-only dispatch leaves eligible stock foreground usage for fallback", async () => {
	setSystemTime(new Date("2026-09-15T05:00:00Z"));
	const h = harness(configPath());
	h.select(FLASH);
	const server = companion(h);
	await h.emit("session_start");
	const message = assistantMessage({ usage: { cost: { ...FLASH.cost, total: 0, totalFromProvider: true } } });
	server.leases[0]!.request.priceFor({ provider: "deepseek", id: FLASH.id })(message.timestamp, message.usage);
	expect(message.usage.cost.input).toBe(0.3);
	const replacement = await h.emit<{ message: AssistantMessage }>("message_end", { message });
	expect(replacement?.message.usage.cost).toMatchObject({ input: 0.15, total: 0, totalFromProvider: true });
});

test("a dispatch carrying the stock route and rate card gets the default before message_end", async () => {
	setSystemTime(new Date("2026-09-15T05:00:00Z"));
	const h = harness(configPath());
	h.select(FLASH);
	const server = companion(h);
	await h.emit("session_start");
	const message = assistantMessage({ usage: { cost: { ...FLASH.cost, total: 0.23, totalFromProvider: true } } });
	server.leases[0]!.request.priceFor(FLASH)(message.timestamp, message.usage);
	expect(message.usage.cost).toMatchObject({ input: 0.15, total: 0.23, totalFromProvider: true });
	expect(await h.emit("message_end", { message })).toBeUndefined();
});

test("an explicit flat schedule can price a DeepSeek endpoint and rate override", async () => {
	setSystemTime(new Date("2026-09-15T05:00:00Z"));
	const path = configPath();
	write(path, { outside: 0.8 });
	const h = harness(path);
	h.select({ ...FLASH, baseUrl: "https://gateway.example/deepseek", cost: RATES });
	const server = companion(h);
	await h.emit("session_start");
	const message = assistantMessage();
	server.leases[0]!.request.priceFor({ provider: "deepseek", id: FLASH.id })(message.timestamp, message.usage);
	expect(message.usage.cost.total).toBeCloseTo(0.6);
	expect(await h.emit("message_end", { message })).toBeUndefined();
	expect(h.status()).toBe(`· ${STATUS_OFF_PEAK} $0.12/$0.48${RATE_UNIT}`);
});

test("an explicit reseller schedule still corrects costs", async () => {
	const path = configPath();
	write(path, { schedules: [{ providers: ["openrouter"], models: ["deepseek/deepseek-v4.1-flash"], outside: 0.8 }] });
	const h = harness(path);
	// Explicit account rates keep this schedule test independent of catalog price changes.
	const model: ModelRate = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash", cost: RATES };
	h.select(model);
	await h.emit("session_start");
	const message = assistantMessage({ provider: model.provider, model: model.id });
	const result = await h.emit<{ message: AssistantMessage }>("message_end", { message });
	expect(result?.message.usage.cost.total).toBeCloseTo(0.6, 12);
	expect(h.status()).toBe(`· ${STATUS_OFF_PEAK} $0.12/$0.48${RATE_UNIT}`);
});

const RATES: RateCard = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 };
const DEEPSEEK: ModelRate = { provider: "deepseek", id: "deepseek-flash", cost: RATES };
const ASTRA: ModelRate = { provider: "openai-codex", id: "gpt-6-astra", cost: { input: 1, output: 6, cacheRead: 0.1, cacheWrite: 0 } };

const ALL_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
/** Both windows together cover the whole UTC day, so the multiplier always applies. */
const EVERY_HOUR = [
	["00:00", "12:00"],
	["12:00", "00:00"],
];
const SURCHARGE = { providers: ["deepseek"], models: ["*"], days: ALL_DAYS, windows: EVERY_HOUR, multiplier: 2, outside: 1 };
const DISCOUNT = { providers: ["deepseek"], models: ["*"], days: ALL_DAYS, windows: EVERY_HOUR, multiplier: 0.5, outside: 1 };

interface CommandOptions {
	handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

const directories: string[] = [];
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
	setSystemTime();
});

function configPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-peak-hours-wiring-"));
	directories.push(dir);
	return join(dir, "pi-peak-hours.json");
}

function assistantMessage(overrides: { provider?: string; model?: string; api?: string; usage?: Partial<AssistantMessage["usage"]> } = {}): AssistantMessage {
	return {
		role: "assistant",
		api: overrides.api ?? "openai-completions",
		provider: overrides.provider ?? "deepseek",
		model: overrides.model ?? "deepseek-flash",
		timestamp: Date.now(),
		usage: {
			input: 1_000_000,
			output: 1_000_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2_000_000,
			cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0, total: 0.75 },
			...overrides.usage,
		},
	} as unknown as AssistantMessage;
}

function harness(path: string, options: { hasUI?: boolean; available?: ModelRate[] } = {}) {
	const listeners = new Map<string, Set<(value: unknown) => void>>();
	const events = {
		on(channel: string, handler: (value: unknown) => void) {
			const handlers = listeners.get(channel) ?? new Set();
			listeners.set(channel, handlers);
			handlers.add(handler);
			return () => { handlers.delete(handler); };
		},
		emit(channel: string, value: unknown) {
			for (const handler of listeners.get(channel) ?? []) handler(value);
		},
	};
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<string, CommandOptions>();
	peakHours(
		{
			events,
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
				handlers.set(event, handler);
			},
			registerCommand: (name: string, options: CommandOptions) => {
				commands.set(name, options);
			},
		} as unknown as ExtensionAPI,
		{ configPath: path },
	);

	const statuses: Array<string | undefined> = [];
	const notes: string[] = [];
	const noteTypes: Array<"info" | "warning" | "error" | undefined> = [];
	let model: ModelRate | undefined;
	const sessionId = crypto.randomUUID();
	const ctx = {
		sessionManager: { getSessionId: () => sessionId },
		modelRegistry: { getAvailable: () => options.available ?? [] },
		hasUI: options.hasUI ?? true,
		ui: {
			setStatus: (key: string, value?: string) => {
				if (key === STATUS_KEY) statuses.push(value);
			},
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notes.push(message);
				noteTypes.push(type);
			},
		},
		get model() {
			return model;
		},
	} as unknown as ExtensionContext;

	cleanups.push(async () => handlers.get("session_shutdown")?.({}, ctx));
	return {
		context: ctx,
		events,
		select(next?: ModelRate) {
			model = next;
		},
		statuses,
		notes,
		noteTypes,
		status: () => statuses.at(-1),
		async emit<T = unknown>(event: string, payload: Record<string, unknown> = {}): Promise<T | undefined> {
			const handler = handlers.get(event);
			if (!handler) return undefined;
			return (await handler({ type: event, ...payload }, ctx)) as T | undefined;
		},
		async command(args: string) {
			await commands.get(COMMAND_PEAK_HOURS)?.handler(args, ctx);
		},
	};
}

function write(path: string, config: unknown): void {
	writeFileSync(path, `${JSON.stringify(config)}\n`, "utf8");
}

interface TimerHandle {
	unref: () => void;
	run: () => void;
	delay: number;
	/** Pending: neither fired nor cleared. */
	live: boolean;
	unrefCalled: boolean;
}

/**
 * Hold the timers the extension schedules, so a boundary can be crossed without
 * waiting for it. `restore` has to run even when an assertion fails.
 */
function captureTimers() {
	const timers: TimerHandle[] = [];
	const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
		callback: () => void,
		delay?: number,
	) => {
		const handle: TimerHandle = {
			unref: () => {
				handle.unrefCalled = true;
			},
			delay: delay ?? 0,
			live: true,
			unrefCalled: false,
			run: () => {
				handle.live = false;
				callback();
			},
		};
		timers.push(handle);
		return handle;
	}) as unknown as typeof setTimeout);
	const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: TimerHandle) => {
		handle.live = false;
	}) as unknown as typeof clearTimeout);

	return {
		timers,
		armed: () => timers.filter((timer) => timer.live),
		restore: () => {
			setSpy.mockRestore();
			clearSpy.mockRestore();
		},
	};
}

describe("peak hours handlers", () => {
	test.each(["foreground", "request"] as const)("preserves provider-billed totals through %s pricing", async (mode) => {
		const path = configPath();
		write(path, { ...SURCHARGE, providers: ["openrouter"] });
		const h = harness(path);
		h.select({ ...DEEPSEEK, provider: "openrouter" });
		const server = mode === "request" ? companion(h) : undefined;
		await h.emit("session_start");
		for (const total of [0, 0.123]) {
			const message = assistantMessage({ provider: "openrouter", usage: {
				cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0, total, totalFromProvider: true },
			} });
			await h.emit("message_start", { message });
			server?.leases[0]!.request.priceFor({ provider: message.provider, id: message.model })(message.timestamp, message.usage);
			const replacement = await h.emit<{ message: AssistantMessage }>("message_end", { message });
			expect((replacement?.message ?? message).usage.cost).toEqual({
				input: 0.3, output: 1.2, cacheRead: 0, cacheWrite: 0, total, totalFromProvider: true,
			});
		}
	});
	test("scales the finalized message and quotes the rate it used", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		const message = assistantMessage();
		await h.emit("message_start", { message });
		const result = await h.emit<{ message: AssistantMessage }>("message_end", { message });

		expect(result?.message.usage.cost.input).toBeCloseTo(0.3, 12);
		expect(result?.message.usage.cost.output).toBeCloseTo(1.2, 12);
		expect(result?.message.usage.cost.total).toBeCloseTo(1.5, 12);
		expect(result?.message.usage.cost.total).toBeCloseTo(
			(result?.message.usage.cost.input ?? 0) + (result?.message.usage.cost.output ?? 0),
			12,
		);
		expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);

		// The replacement keeps everything else about the message.
		expect(result?.message.provider).toBe("deepseek");
		expect(result?.message.usage.input).toBe(1_000_000);
	});

	test("uses the request start, not the response start, across a window boundary", async () => {
		const path = configPath();
		write(path, {
			providers: ["deepseek"],
			models: ["*"],
			days: ALL_DAYS,
			windows: [["01:00", "02:00"]],
			multiplier: 2,
			outside: 1,
		});
		const h = harness(path);
		h.select(DEEPSEEK);
		try {
			// 2026-09-15 is a Tuesday. The request arrives before the window opens.
			setSystemTime(new Date("2026-09-15T00:59:59Z"));
			await h.emit("session_start");
			const message = assistantMessage(); // provider invocation stamps this response
			// A warming request starts after the foreground request, across the edge.
			setSystemTime(new Date("2026-09-15T01:00:01Z"));
			await h.emit("before_provider_request");
			await h.emit("message_start", { message });
			const result = await h.emit<{ message: AssistantMessage }>("message_end", { message });
			// Off-peak at the request start: no correction is applied.
			expect(result).toBeUndefined();
		} finally {
			await h.emit("session_shutdown");
			setSystemTime();
		}
	});

	test("scales a message at most once, including its replacement", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		const message = assistantMessage();
		const first = await h.emit<{ message: AssistantMessage }>("message_end", { message });
		expect(first?.message.usage.cost.total).toBeCloseTo(1.5, 12);

		// A retry re-delivers the original object.
		expect(await h.emit("message_end", { message })).toBeUndefined();
		// A replay of what we returned is a different object with the same identity.
		expect(await h.emit("message_end", { message: first?.message })).toBeUndefined();
	});

	test("two loaded copies do not scale a message twice", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const first = harness(path);
		const second = harness(path);
		first.select(DEEPSEEK);
		second.select(DEEPSEEK);
		await first.emit("session_start");
		await second.emit("session_start");

		const message = assistantMessage();
		const scaled = await first.emit<{ message: AssistantMessage }>("message_end", { message });
		expect(scaled?.message.usage.cost.total).toBeCloseTo(1.5, 12);

		// pi applies the replacement by copying it onto the original in place, so the
		// second copy sees that same object carrying a cost it did not write.
		Object.assign(message, scaled?.message);
		expect(await second.emit("message_end", { message })).toBeUndefined();
		expect(message.usage.cost.total).toBeCloseTo(1.5, 12);
	});

	test("ignores messages it cannot correct", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		expect(await h.emit("message_end", { message: { role: "user" } })).toBeUndefined();
		expect(await h.emit("message_end", { message: assistantMessage({ provider: "anthropic", model: "claude-opus" }) })).toBeUndefined();
		expect(await h.emit("message_end", { message: { role: "assistant", usage: {} } })).toBeUndefined();
		expect(await h.emit("message_end", { message: { role: "assistant" } })).toBeUndefined();
	});

	test("applies a discount schedule downwards", async () => {
		const path = configPath();
		write(path, DISCOUNT);
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		const result = await h.emit<{ message: AssistantMessage }>("message_end", { message: assistantMessage() });

		expect(result?.message.usage.cost.total).toBeCloseTo(0.375, 12);
		expect(h.status()).toBe(`· ${STATUS_OFF_PEAK} $0.075/$0.3${RATE_UNIT}`);
	});

	test("clears the status when no model is selected or the session ends", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const h = harness(path);
		h.select(undefined);
		await h.emit("session_start");
		expect(h.status()).toBeUndefined();

		h.select(DEEPSEEK);
		await h.emit("model_select", { model: DEEPSEEK });
		expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);

		await h.emit("session_shutdown");
		expect(h.status()).toBeUndefined();
	});

	test("follows the selected model, and hides an uncovered one", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		h.select(ASTRA);
		await h.emit("model_select", { model: ASTRA });
		expect(h.status()).toBeUndefined();

		h.select(DEEPSEEK);
		await h.emit("model_select", { model: DEEPSEEK });
		expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);
		await h.emit("turn_start", { turnIndex: 3 });
		expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);
	});
	test("toggles from the command and persists the choice", async () => {
		const path = configPath();
		write(path, { ...SURCHARGE, active: true });
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		await h.command("off");
		expect(JSON.parse(readFileSync(path, "utf8")).active).toBe(false);
		expect(h.status()).toBeUndefined();
		await h.command("status");
		expect(h.notes.at(-1)).toContain("Peak hours: off.");

		await h.command("on");
		expect(JSON.parse(readFileSync(path, "utf8")).active).toBe(true);
		expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);
		expect(h.notes.at(-1)).toContain("peak ×2 right now");

		await h.command("nonsense");
		expect(h.notes.at(-1)).toBe("Usage: /peak-hours [on|off|status]");
	});

	test("survives a malformed config, refuses to overwrite it, and still reports a rate", async () => {
		const path = configPath();
		const original = "{not json";
		writeFileSync(path, original, "utf8");
		const h = harness(path);
		h.select(FLASH);
		// Wednesday 05:00 UTC is outside the stock DeepSeek windows, so the
		// fallback schedule's ×0.5 is deterministic.
		setSystemTime(new Date("2026-09-16T05:00:00Z"));
		await h.emit("session_start");

		const message = assistantMessage({ usage: { cost: { ...FLASH.cost, cacheRead: 0, total: 1.5 } } });
		const result = await h.emit<{ message: AssistantMessage }>("message_end", { message });
		expect(result?.message.usage.cost.total).toBeCloseTo(0.75, 12);
		expect(h.status()).toBe(`· ${STATUS_OFF_PEAK} $0.15/$0.6${RATE_UNIT}`);
		await h.command("off");
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(h.notes.at(-1)).toMatch(/failed to save configuration/);
		expect(h.noteTypes.at(-1)).toBe("error");
		expect(h.status()).toBe(`· ${STATUS_OFF_PEAK} $0.15/$0.6${RATE_UNIT}`);
	});

	test("a failed toggle save reports failure and keeps the previous setting", async () => {
		const path = configPath();
		write(path, { ...SURCHARGE, active: true });
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");
		const original = readFileSync(path, "utf8");
		const writeSpy = spyOn(fs, "writeFileSync").mockImplementation(() => {
			throw new Error("SECRET-BACKEND-BODY");
		});
		try {
			await h.command("off");
		} finally {
			writeSpy.mockRestore();
		}
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(h.notes.at(-1)).toMatch(/failed to save configuration/);
		expect(h.notes.at(-1)).not.toContain("SECRET-BACKEND-BODY");
		expect(h.noteTypes.at(-1)).toBe("error");
		expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);
	});

	test("does nothing when the config turns correction off", async () => {
		const path = configPath();
		write(path, { ...SURCHARGE, active: false });
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		expect(h.status()).toBeUndefined();
		expect(await h.emit("message_end", { message: assistantMessage() })).toBeUndefined();
	});

	test("treats a malformed active flag as the default, not as off", async () => {
		const path = configPath();
		write(path, { ...SURCHARGE, active: 0 });
		const h = harness(path);
		h.select(DEEPSEEK);
		await h.emit("session_start");

		expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);
		const result = await h.emit<{ message: AssistantMessage }>("message_end", { message: assistantMessage() });
		expect(result?.message.usage.cost.total).toBeCloseTo(1.5, 12);
	});
});

// The companion is a boundary here, not a second provider implementation. It
// accepts leases and exposes the exact dispatch/terminal callbacks in the wire contract.
function companion(h: ReturnType<typeof harness>, accept = (_request: UsageRequest) => true) {
	const requests: UsageRequest[] = [];
	const leases: Array<{ request: UsageRequest; installed: boolean; removed: boolean }> = [];
	h.events.on(OBSERVE_USAGE, (value) => {
		const request = value as UsageRequest;
		requests.push(request);
		request.handled = true;
		if (!accept(request)) { request.respond(undefined); return; }
		const state = { request, installed: true, removed: false };
		leases.push(state);
		request.respond({
			provider: request.model.provider,
			api: request.model.api,
			isInstalled: () => state.installed && !state.removed,
			remove: () => { state.removed = true; },
		});
	});
	return { requests, leases };
}

describe("request-wide pricing client", () => {
	// Existing foreground tests cannot expose a dispatch-time decision being
	// overwritten by config refresh, or the fallback scaling stream usage twice.
	test.each([
		{ name: "scaled", active: true, started: "01:30", factor: 2 },
		{ name: "1x", active: true, started: "00:59", factor: 1 },
		{ name: "inactive", active: false, started: "01:30", factor: 1 },
	])("freezes $name decisions at dispatch and never reapplies fallback", async ({ active, started, factor }) => {
		const path = configPath();
		write(path, { active, windows: [["01:00", "02:00"]], multiplier: 2, outside: 1 });
		const h = harness(path);
		h.select(DEEPSEEK_MODELS["deepseek-flash"]);
		const server = companion(h);
		await h.emit("session_start");
		setSystemTime(new Date("2026-09-15T05:00:00Z"));
		const dispatch = server.leases[0]!.request.priceFor({ provider: "deepseek", id: "deepseek-flash" });
		setSystemTime(new Date(`2026-09-15T${started}:00Z`));
		const message = assistantMessage({ usage: {
			cacheRead: 11, cacheWrite: 7, totalTokens: 2_000_018,
			// Existing request-specific correction, such as /fast, must survive.
			cost: { input: 0.45, output: 1.8, cacheRead: 0.03, cacheWrite: 0.12, total: 2.4 },
		} });
		const tokens = { ...message.usage };
		write(path, { ...SURCHARGE, multiplier: 3 });
		await h.command("on");
		setSystemTime(new Date("2026-09-15T05:00:00Z"));
		dispatch(message.timestamp, message.usage);
		expect(message.usage.cost).toEqual({ input: 0.45 * factor, output: 1.8 * factor, cacheRead: 0.03 * factor, cacheWrite: 0.12 * factor, total: 2.4 * factor });
		expect({ ...message.usage, cost: tokens.cost }).toEqual(tokens);
		// Replayed terminal usage and a different message sharing that usage are
		// protected globally, not merely by the old message-object guard.
		dispatch(message.timestamp, message.usage);
		expect(await h.emit("message_end", { message })).toBeUndefined();
		expect(await h.emit("message_end", { message: { ...message } })).toBeUndefined();
		expect(message.usage.cost.total).toBeCloseTo(2.4 * factor, 12);
	});

	test.each(["before", "after"])("acquires when companion starts %s the client and reacquires retired leases", async (order) => {
		const path = configPath();
		write(path, SURCHARGE);
		const h = harness(path);
		h.select(DEEPSEEK);
		if (order === "after") await h.emit("session_start");
		const server = companion(h);
		if (order === "before") await h.emit("session_start");
		else h.events.emit(USAGE_OBSERVER_READY, { context: h.context });
		expect(server.leases).toHaveLength(1);
		const first = server.leases[0]!;
		first.installed = false;
		await h.emit("before_agent_start");
		expect(first.removed).toBe(true);
		expect(server.leases).toHaveLength(2);
		await h.emit("model_select", { model: DEEPSEEK });
		expect(server.leases).toHaveLength(2);
	});

	test("leases two APIs on one provider and retires each independently", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const completions = { ...DEEPSEEK_MODELS["deepseek-flash"], api: "openai-completions" };
		const responses = { ...completions, id: "responses-model", api: "openai-responses" };
		const h = harness(path, { available: [completions, responses] });
		h.select(completions);
		const server = companion(h);
		await h.emit("session_start");
		expect(server.leases.map((lease) => lease.request.model.api)).toEqual([completions.api, responses.api]);
		const [first, second] = server.leases;
		first!.installed = false;
		await h.emit("before_agent_start");
		expect(first!.removed).toBe(true);
		expect(second!.removed).toBe(false);
		expect(server.leases.map((lease) => lease.request.model.api)).toEqual([completions.api, responses.api, completions.api]);
		second!.installed = false;
		await h.emit("before_agent_start");
		expect(second!.removed).toBe(true);
		expect(server.leases[2]!.removed).toBe(false);
		expect(server.leases.map((lease) => lease.request.model.api)).toEqual([completions.api, responses.api, completions.api, responses.api]);
		await h.emit("session_shutdown");
		expect(server.leases.every((lease) => lease.removed)).toBe(true);
	});

	test("covers available custom schedules plus current, tries candidate APIs, and prices the actual target", async () => {
		const path = configPath();
		write(path, { schedules: [
			{ providers: ["fixture"], models: ["cheap"], outside: 0.5 },
			{ providers: ["fixture"], models: ["*"], outside: 2 },
			{ providers: ["deepseek"], outside: 0.5 },
		] });
		const model = (id: string, api: string) => ({ ...DEEPSEEK_MODELS["deepseek-flash"], provider: "fixture", id, api });
		const rejected = model("unavailable", "unsupported");
		const accepted = model("expensive", "openai-completions");
		const h = harness(path, { available: [rejected, accepted, model("cheap", "openai-completions"), ASTRA] });
		h.select(DEEPSEEK); // included even if not in getAvailable()
		const server = companion(h, (request) => request.model.api !== "unsupported");
		await h.emit("session_start");
		expect(server.requests.map((request) => request.model.id)).toEqual([DEEPSEEK.id, "unavailable", "expensive"]);
		expect(server.requests.at(-1)?.model).toBe(accepted); // full model, not a reconstructed key
		const fixture = server.leases.find((lease) => lease.request.model.provider === "fixture")!;
		for (const [id, factor] of [["cheap", 0.5], ["expensive", 2]] as const) {
			const message = assistantMessage({ provider: "fixture", model: id });
			fixture.request.priceFor({ provider: "fixture", id })(message.timestamp, message.usage);
			expect(message.usage.cost.total).toBeCloseTo(0.75 * factor, 12);
			expect(await h.emit("message_end", { message })).toBeUndefined();
		}
	});

	test("keeps in-flight snapshots after schedule removal and releases only owned leases on SDK disposal", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const h = harness(path);
		h.select(DEEPSEEK);
		const server = companion(h);
		await h.emit("session_start");
		const lease = server.leases[0]!;
		const finish = lease.request.priceFor(DEEPSEEK);
		write(path, { providers: ["other"], outside: 0.5 });
		await h.command("status");
		expect(lease.removed).toBe(false);
		const message = assistantMessage();
		finish(message.timestamp, message.usage);
		expect(message.usage.cost.total).toBeCloseTo(1.5, 12);
		const other = harness(path);
		other.select({ ...DEEPSEEK, provider: "other" });
		const otherServer = companion(other);
		await other.emit("session_start");
		cleanupSessionResources(h.context.sessionManager.getSessionId());
		expect(lease.removed).toBe(true);
		expect(otherServer.leases[0]!.removed).toBe(false);
		h.events.emit(USAGE_OBSERVER_READY, { context: h.context });
		expect(server.leases).toHaveLength(1);
	});

	test("client-first readiness covers the current catalog's auxiliary providers synchronously", async () => {
		const path = configPath();
		write(path, { schedules: [{ providers: ["deepseek", "fixture"], outside: 0.5 }] });
		const auxiliary = { ...DEEPSEEK_MODELS["deepseek-flash"], provider: "fixture" };
		const h = harness(path, { available: [auxiliary] });
		h.select(DEEPSEEK);
		await h.emit("session_start");
		const server = companion(h);
		h.events.emit(USAGE_OBSERVER_READY, { context: h.context });
		expect(server.leases.map((lease) => lease.request.model.provider)).toEqual(["deepseek", "fixture"]);
	});

	test("installs every discovered lease from the synchronous catalog before session start returns", async () => {
		const path = configPath();
		write(path, SURCHARGE);
		const completions = { ...DEEPSEEK_MODELS["deepseek-flash"], api: "openai-completions" };
		const responses = { ...completions, id: "responses-model", api: "openai-responses" };
		const h = harness(path, { available: [completions, responses] });
		h.select(completions);
		const server = companion(h);
		// The handler completes without yielding, so both leases exist before the
		// session-start event returns to the host.
		const starting = h.emit("session_start");
		expect(server.leases.map((lease) => lease.request.model.api)).toEqual([completions.api, responses.api]);
		await starting;
	});

	test("ignores readiness from another session, registry, or a stopped owner", async () => {
		const h = harness(configPath());
		h.select(DEEPSEEK);
		await h.emit("session_start");
		const server = companion(h);
		const other = harness(configPath());
		h.events.emit(USAGE_OBSERVER_READY, { context: other.context });
		h.events.emit(USAGE_OBSERVER_READY, { context: { ...h.context, sessionManager: other.context.sessionManager } });
		h.events.emit(USAGE_OBSERVER_READY, { context: { ...h.context, modelRegistry: other.context.modelRegistry } });
		expect(server.requests).toHaveLength(0);
		cleanupSessionResources(h.context.sessionManager.getSessionId());
		h.events.emit(USAGE_OBSERVER_READY, { context: h.context });
		expect(server.requests).toHaveLength(0);
	});
});

describe("window boundary timer", () => {
	/** One window, every day, so the clock can be moved to any hour under test. */
	const NIGHT_WINDOW = {
		providers: ["deepseek"],
		models: ["*"],
		days: ALL_DAYS,
		windows: [["01:00", "04:00"]],
		multiplier: 2,
		outside: 1,
	};

	test("re-renders the footer when the window turns over while the session is idle", async () => {
		const path = configPath();
		write(path, NIGHT_WINDOW);
		const h = harness(path);
		h.select(DEEPSEEK);

		// 2026-09-15 is a Tuesday, so 03:59:30Z is 30 seconds inside the window.
		setSystemTime(new Date("2026-09-15T03:59:30Z"));
		const timers = captureTimers();

		try {
			await h.emit("session_start");
			expect(h.status()).toBe(`· ${STATUS_PEAK} $0.3/$1.2${RATE_UNIT}`);
			// Armed for the boundary itself, not for a poll interval.
			expect(timers.armed()).toHaveLength(1);
			expect(timers.armed()[0]?.delay).toBe(30_000);

			// An idle half-minute: no turn, no message, no model change. Only the timer runs.
			setSystemTime(new Date("2026-09-15T04:00:01Z"));
			timers.armed()[0]?.run();

			expect(h.status()).toBe(`· $0.15/$0.6${RATE_UNIT}`);
			// The expired timer is gone, and the next boundary is 01:00 the next day.
			expect(timers.armed()).toHaveLength(1);
			expect(timers.armed()[0]?.delay).toBe(new Date("2026-09-16T01:00:00Z").getTime() - Date.now());
		} finally {
			timers.restore();
			setSystemTime();
		}
	});

	test("keeps a timer armed only while a status is there to refresh", async () => {
		const path = configPath();
		write(path, NIGHT_WINDOW);
		const h = harness(path);
		const timers = captureTimers();

		try {
			// A model no schedule covers has no footer entry that can expire.
			h.select(ASTRA);
			await h.emit("session_start");
			expect(timers.armed()).toHaveLength(0);

			h.select(DEEPSEEK);
			await h.emit("model_select", { model: DEEPSEEK });
			expect(timers.armed()).toHaveLength(1);
			// Unreferenced, so a pending boundary never holds the process open.
			expect(timers.armed()[0]?.unrefCalled).toBe(true);

			// Switching away disarms what the covered model armed.
			h.select(ASTRA);
			await h.emit("model_select", { model: ASTRA });
			expect(timers.armed()).toHaveLength(0);

			// So does turning correction off.
			h.select(DEEPSEEK);
			await h.emit("model_select", { model: DEEPSEEK });
			expect(timers.armed()).toHaveLength(1);
			await h.command("off");
			expect(timers.armed()).toHaveLength(0);

			// A live timer must not outlive the session it was armed for.
			await h.command("on");
			expect(timers.armed()).toHaveLength(1);
			await h.emit("session_shutdown");
			const writes = h.statuses.length;
			await h.emit("turn_start");
			await h.emit("message_end", { message: assistantMessage() });
			expect(h.statuses).toHaveLength(writes);
			expect(timers.armed()).toHaveLength(0);
		} finally {
			timers.restore();
		}
	});

	test("arms nothing for a model with no rate to quote", async () => {
		const path = configPath();
		write(path, NIGHT_WINDOW);
		const h = harness(path);
		// Covered by the schedule, but pi records no cost for it, so there is no
		// footer entry for a boundary to invalidate.
		const free: ModelRate = { provider: "deepseek", id: "deepseek-flash", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
		h.select(free);
		const timers = captureTimers();

		try {
			await h.emit("session_start");
			expect(h.status()).toBeUndefined();
			expect(timers.armed()).toHaveLength(0);
		} finally {
			timers.restore();
		}
	});

	test("arms nothing for a schedule whose rate never moves", async () => {
		const path = configPath();
		// A window costing the same as the hours around it: a status, but no edge to refresh it at.
		write(path, { ...NIGHT_WINDOW, multiplier: 1, outside: 1 });
		const h = harness(path);
		h.select(DEEPSEEK);
		const timers = captureTimers();

		try {
			await h.emit("session_start");
			expect(h.status()).toBe(`· $0.15/$0.6${RATE_UNIT}`);
			expect(timers.armed()).toHaveLength(0);
		} finally {
			timers.restore();
		}
	});

	test("leaves print and JSON modes alone", async () => {
		const path = configPath();
		write(path, NIGHT_WINDOW);
		const h = harness(path, { hasUI: false });
		h.select(DEEPSEEK);
		const timers = captureTimers();

		try {
			await h.emit("session_start");
			// The status is still computed; there is just no footer to refresh.
			expect(h.status()).toBeDefined();
			expect(timers.armed()).toHaveLength(0);
		} finally {
			timers.restore();
		}
	});
});
