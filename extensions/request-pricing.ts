import { registerSessionResourceCleanup, type Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const OBSERVE_USAGE = "pi-provider-compaction:observe-usage";
export const USAGE_OBSERVER_READY = "pi-provider-compaction:usage-observer-ready";
type TargetModel = NonNullable<ExtensionContext["model"]>;
// The current companion sends only provider/id. Accept dispatch metadata if
// supplied, but never reconstruct it from the model that installed the lease.
export type PricingTarget = { provider: string; id: string; api?: string } &
	Partial<Pick<TargetModel, "baseUrl" | "cost">>;

export interface UsageLease {
	provider: string;
	api: TargetModel["api"];
	isInstalled(): boolean;
	remove(): void;
}

export interface UsageRequest {
	context: ExtensionContext;
	model: TargetModel;
	priceFor(model: PricingTarget): (timestamp: number, usage: Usage) => void;
	respond(lease: UsageLease | undefined): void;
	handled?: boolean;
}

// Shared with foreground fallback and separately loaded copies of the extension.
// Unchanged decisions (1x, disabled, uncovered) are handled too: a later config
// refresh must not reprice a request whose decision was sampled at dispatch.
const PRICED_USAGE = Symbol.for("pi-peak-hours.priced-usage");
const shared = globalThis as typeof globalThis & { [PRICED_USAGE]?: WeakSet<object> };
export const handledUsage = shared[PRICED_USAGE] ??= new WeakSet<object>();

export function applyMultiplier(cost: Usage["cost"], multiplier: number): Usage["cost"] {
	const scaled = {
		...cost,
		input: cost.input * multiplier,
		output: cost.output * multiplier,
		cacheRead: cost.cacheRead * multiplier,
		cacheWrite: cost.cacheWrite * multiplier,
	};
	if (cost.totalFromProvider !== true) scaled.total = scaled.input + scaled.output + scaled.cacheRead + scaled.cacheWrite;
	return scaled;
}

interface PricingRules {
	covers(model: PricingTarget): boolean;
	/** Capture the decision at dispatch, or leave usage to foreground fallback. */
	snapshot(model: PricingTarget): ((timestamp: number) => number) | undefined;
}

function leaseKey(target: Pick<TargetModel, "provider" | "api">): string {
	return JSON.stringify([target.provider, target.api]);
}

/** Usage-only client of the companion's safe shared provider dispatcher. */
export function requestPricing(pi: ExtensionAPI, rules: PricingRules, onRetire: () => void) {
	let owner: { context: ExtensionContext; sessionId: string } | undefined;
	const leases = new Map<string, UsageLease>();
	let unsubscribeReady: (() => void) | undefined;
	let unregisterCleanup: (() => void) | undefined;

	function owns(context: ExtensionContext): boolean {
		return owner !== undefined && context.modelRegistry === owner.context.modelRegistry &&
			context.sessionManager.getSessionId() === owner.sessionId;
	}

	function stop(): void {
		owner = undefined;
		unsubscribeReady?.();
		unsubscribeReady = undefined;
		unregisterCleanup?.();
		unregisterCleanup = undefined;
		for (const lease of leases.values()) lease.remove();
		leases.clear();
		onRetire();
	}

	function priceFor(model: PricingTarget): (timestamp: number, usage: Usage) => void {
		const selectMultiplier = rules.snapshot(model);
		return (timestamp, usage) => {
			if (!selectMultiplier) return;
			if (handledUsage.has(usage)) return;
			handledUsage.add(usage);
			const multiplier = selectMultiplier(timestamp);
			if (multiplier !== 1) usage.cost = applyMultiplier(usage.cost, multiplier);
		};
	}

	function reconcile(context: ExtensionContext, model = context.model): void {
		if (!owns(context) || !owner) return;
		const current = owner;
		current.context = context;
		for (const [key, lease] of leases) {
			if (!lease.isInstalled()) { lease.remove(); leases.delete(key); }
		}
		const tryModel = (candidate: TargetModel) => {
			if (owner !== current || !owns(context) || !rules.covers(candidate) || leases.has(leaseKey(candidate))) return;
			const request: UsageRequest = {
				context: current.context,
				model: candidate,
				priceFor,
				respond(lease) {
					if (!lease) return;
					const key = leaseKey(lease);
					if (owner !== current || !owns(context) || leases.has(key) || !lease.isInstalled()) { lease.remove(); return; }
					leases.set(key, lease);
				},
			};
			pi.events.emit(OBSERVE_USAGE, request);
		};
		// Cover the selected model first: readiness can precede dispatch.
		// getAvailable is a synchronous snapshot; only the host's refresh is async.
		if (model) tryModel(model);
		// A lease covers only its provider/API pair. Keep trying other APIs even
		// after one succeeds, and other candidates when a lease fails.
		for (const candidate of context.modelRegistry.getAvailable()) tryModel(candidate);
		// Keep acquired leases until retirement, even after schedule removal, so
		// requests already in flight can finish with their dispatch snapshots.
	}

	return {
		start(context: ExtensionContext): void {
			stop();
			const sessionId = context.sessionManager.getSessionId();
			owner = { context, sessionId };
			unsubscribeReady = pi.events.on(USAGE_OBSERVER_READY, (value) => {
				const ready = value as { context?: ExtensionContext } | undefined;
				if (ready?.context && owner && owns(ready.context)) reconcile(owner.context);
			});
			unregisterCleanup = registerSessionResourceCleanup((disposedId) => {
				if (disposedId === undefined || disposedId === sessionId) stop();
			});
			reconcile(context);
		},
		reconcile,
		isCurrent: owns,
		stop,
	};
}
