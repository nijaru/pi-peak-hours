# pi-peak-hours

Correct pi's recorded cost for providers that charge more during peak hours, and show the multiplier in the footer status.

Limit the built-in DeepSeek schedule to the verified model IDs, direct API route, and pinned peak rate cards. Do not infer eligibility from a provider/model ID or the model that installed a companion lease. A key-only companion can price explicit schedules but leaves the built-in schedule to `message_end` with matching foreground model metadata. Correction remains an estimate: server arrival and Chinese public holidays are not modeled.

## Stack

TypeScript, Bun. Pi extension API (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`).

## Testing

```bash
bun run check
```

No build step — pi loads the extension directly.

## Invariants

- Rate selection uses the assistant message timestamp, captured by Pi providers at invocation before HTTP dispatch. Do not use the global payload hook: cache warming replays it without foreground message events.
- A message is scaled at most once, including the replacement returned to pi; retries re-deliver the same object.
- The footer quotes the rate in force (input/output per million tokens) and names the direction: `▲ peak` above the recorded rate, `▼ off-peak` below it.
- The footer follows the window it quotes. pi emits nothing while a session is idle, so a timer armed for the next instant the quoted rate changes re-renders it. It is armed only while a status is actually on screen, from the same clock reading as that status, and cleared in `session_shutdown`.
- Scale the four catalog cost fields and recompute estimated totals. Preserve provider-billed `total` values (`totalFromProvider: true`), including zero. Token counts are never modified.
- A malformed field keeps its default, including `active`; a malformed file warns and resolves to defaults. The extension never throws inside a message handler.

## Integration discipline

Merge only a coherent, independently usable slice: it must be complete as a user-facing capability or behavior-preserving infrastructure with a tested contract that leaves `main` usable. Keep incomplete scaffolding and dependent follow-ups on feature branches. Before merging, run `bun run check` and inspect the complete diff.

## Key Files

```
extensions/index.ts   # schedule parsing, peak detection, cost correction, status timer, command
tests/                # schedule, boundary, wrapping-window, config, and handler tests
```
