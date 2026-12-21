# pi-peak-hours

Adjust Pi’s cost estimates for time-of-day pricing. The footer shows the current input and output rates per million tokens. Run `/peak-hours` to see which schedule applies.

By default, the extension discounts `deepseek-flash` and `deepseek-v4-pro` by 50% outside DeepSeek’s weekday peak hours (01:00–04:00 and 06:00–10:00 UTC). It only applies this discount on the direct DeepSeek API (`https://api.deepseek.com`, `openai-completions`) when all four model prices match the published peak rates. For other providers, resellers, or custom prices, [configure a schedule](#configuration).

## Install

```bash
pi install npm:@nijaru/pi-peak-hours
```

For a manual install, copy both files from `extensions/` into `~/.pi/agent/extensions/peak-hours/`, keeping `index.ts` and `request-pricing.ts` together.

By itself, the extension adjusts finalized foreground assistant messages. Install [pi-provider-compaction](https://github.com/nijaru/pi-provider-compaction) to also adjust observed compaction, branch summary, and cache warming requests before Pi records their costs. Both paths preserve token counts and other cost adjustments such as `/fast`.

Request-wide pricing requires a companion that supports the `pi-provider-compaction:observe-usage` event. For the built-in schedule, the companion must also pass the dispatched model's API, base URL, and rate card. A companion that sends only provider and model ID still supports explicit schedules; the built-in schedule falls back to foreground `message_end` and requires the message to match the selected model.

## Usage

```
/peak-hours           # show the effective schedule and the current rate
/peak-hours on|off    # toggle correction; persists to pi-peak-hours.json
```

`/peak-hours status` also reloads the configuration. When the companion can decide pricing at dispatch, in-flight requests keep that decision. Foreground fallback uses the configuration at `message_end`.

With DeepSeek’s peak prices as the base, the footer changes from `· $0.30/$1.20/M` to `· ▼ off-peak $0.15/$0.60/M` at the end of a peak window. Arrows mark rates above (▲) or below (▼) the base. The footer updates even when Pi is idle and disappears when pricing is off, no schedule matches, or Pi records no cost.

The footer shows the current rate. Each request uses the rate at invocation, even if it finishes after the rate changes. Estimates use Pi’s model prices, not a live price lookup, and don’t account for server arrival times or Chinese public holidays.

## Configuration

Optional. `~/.pi/agent/extensions/pi-peak-hours.json` keeps the stock-only guard when it only sets `active`. Set a valid flat schedule field to opt into explicit pricing: omitted fields still inherit DeepSeek's schedule, but matching uses provider and model filters rather than the stock route and rate card. A `schedules` list with at least one schedule replaces the default outright.

```json
{
  "active": true,
  "multiplier": 1,
  "outside": 0.5,
  "windows": [["01:00", "04:00"], ["06:00", "10:00"]],
  "days": ["mon", "tue", "wed", "thu", "fri"],
  "providers": ["deepseek"],
  "models": ["*"]
}
```

Times are **UTC**. `days` accepts names or `0`–`6` (`0` is Sunday). `providers` and `models` accept `*` globs, so a self-hosted gateway or a reseller (`"providers": ["tokenrouter"], "models": ["deepseek/*"]`) can pick up the same schedule.

`multiplier` applies **inside** `windows` and `outside` applies everywhere else. Either may be below 1, because not every provider prices the same way round. A window may carry its own `multiplier`, which wins for that window:

```json
"windows": [{ "start": "22:00", "end": "08:00", "multiplier": 0.4 }]
```

**Pick the side that matches your own rate card.** The extension scales the rate pi recorded; it does not look up current provider prices. If you override rates in `models.json`, set multipliers for your base rate. `/peak-hours status` shows the current estimate.

```json
// Your models.json pins DeepSeek direct to the off-peak rate: scale up at peak.
{ "multiplier": 2, "outside": 1 }

// A custom gateway bills this model at the direct peak rate: scale down off-peak.
{ "providers": ["my-gateway"], "models": ["deepseek-flash"], "multiplier": 1, "outside": 0.5 }
```

### Other providers

A `schedules` list replaces the built-in schedule with one entry per service. Each entry starts from a clean slate rather than inheriting DeepSeek's windows. Omitted `providers` or `models` match everything in a list entry. In either config format, an empty or malformed filter matches nothing. Use an array of nonblank strings.

**Z.ai coding plan** — the standard credit rate during the weekday peak window, half of it everywhere else (docs.z.ai/devpack). This is inverted relative to DeepSeek: `06:00–10:00` UTC Monday–Friday is the *expensive* side, so the windows match and the multiplier lands below 1.

```json
{
  "schedules": [
    { "providers": ["zai"], "windows": [["06:00", "10:00"]], "days": ["mon", "tue", "wed", "thu", "fri"],
      "multiplier": 1, "outside": 0.5 }
  ]
}
```

Note that a coding plan is billed in credits against a subscription, so pi's cost for it is a list-price estimate either way.

**Alibaba Model Studio (Qwen)** — a limited-time night discount: night is `22:00–08:00` UTC+8 (`14:00–00:00` UTC) and the percentage is quoted per model, so the schedule is per model too. The example below is the published `night 60% off / daytime 20% off` shape.

```json
{
  "schedules": [
    { "providers": ["qwen"], "models": ["qwen3.8-max"],
      "windows": [
        { "start": "14:00", "end": "00:00", "multiplier": 0.4 },
        { "start": "00:00", "end": "14:00", "multiplier": 0.8 }
      ], "outside": 1 }
  ]
}
```

**Xiaomi MiMo Token Plan** — subscription credits rather than the pay-as-you-go API (which is flat-rate): the night rate consumes 0.8× credits from 00:00–08:00 Beijing (16:00–24:00 UTC) daily ([docs](https://mimo.mi.com/static/docs/price/token-plan.md)), as a `schedules` entry: `{ "providers": ["xiaomi-token-plan-*"], "windows": [["16:00", "00:00"]], "multiplier": 0.8, "outside": 1 }`.

The extension does not fetch pricing from OpenRouter or any other provider. Configure a schedule only if time-of-day billing applies to your specific route and account.

A malformed field falls back to its default rather than disabling the extension; a malformed file warns and resolves to defaults. `/peak-hours on|off` refuses to rewrite a malformed, unreadable, or non-object config and reports that the save failed, leaving the existing file untouched.

## Design notes

- **Only the selected model drives the indicator.** Schedules are provider- and model-scoped, so the footer shows no rate for uncovered models. A rate above the recorded one reads `peak`, below it `off-peak`.
- **The footer follows the window it quotes.** pi has no render tick and fires no event while a session is idle, and a rate that changes at 04:00 would otherwise stay on screen until the next turn. The extension arms a single timer for the next instant the quoted rate changes and re-arms it after each fire, from the same clock reading as the status it is keeping fresh. It arms nothing when there is no status on screen, and the timer is unreferenced and cleared on session shutdown, so it neither holds pi open nor outlives its session.
- **Rate by provider invocation.** Pi providers timestamp each assistant message before preparing and sending its HTTP request. That timestamp selects the multiplier, not completion time or the shared payload hook. When the companion has enough metadata to decide at dispatch, active state and schedules are captured then. Foreground fallback uses the configuration at `message_end`.
- **Scaled once.** Global weak identity guards protect usage and foreground message objects across loaded copies, retries, and returned replacements. A completed dispatch decision is marked handled even when it leaves the estimate unchanged, so fallback cannot overwrite it after a config change.
- **Shared ownership.** The client requests usage-only leases for covered available models and the current model, deduplicated by provider and API. The companion scopes callbacks to the owning session. Retired leases are reacquired on reconciliation; shutdown and SDK disposal remove only this client's leases. Neither catalogs nor unrelated provider slots are replaced.
- **Only cost moves.** The four catalog cost fields are scaled and estimated totals are recomputed from them. Provider-reported billed totals are preserved, including zero. Token counts are untouched, so rate-from-cost derivations stay self-consistent — including pi's cache-miss accounting, which derives its paid and read rates from the same message and scales with it.
- **Coverage.** Only requests observed by the companion's safe dispatcher receive request-wide correction. Unavailable models, unsupported provider registrations, and usage reported independently by tools can remain uncorrected. Without the companion, coverage is foreground assistant messages only. The default weekday schedule does not encode Chinese public holidays, which DeepSeek treats as off-peak; holiday costs can therefore be overstated.

## Stack

TypeScript, Bun. `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` are host-provided peers; the latter supplies session-resource cleanup for SDK disposal. No build step — pi loads `extensions/index.ts` directly.

## Testing

```bash
bun run check
```
