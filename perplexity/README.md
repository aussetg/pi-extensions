# Perplexity Decisions

Registers Perplexity's `pplx-decider-v1.1-27b` and `pplx-decider-v1-27b` as Pi
**classifier** models. They return probabilities, not text, so they are used
through codemode or `ctx.modelRegistry.classify()`, not the `/model` chat picker.
This extension does not add Perplexity's Agent, Search, or Router APIs.

## Use

This directory is already in Pi's user extension location. Run `/reload`, then
authenticate with `/login` → **Perplexity**, or start Pi with
`PERPLEXITY_API_KEY` set. Create a key at <https://console.perplexity.ai>.

To set an environment key in fish without putting it in shell history:

```fish
read --silent --prompt-str 'Perplexity API key: ' key
set -gx PERPLEXITY_API_KEY $key
set -e key
pi
```

An existing Pi process does not inherit later changes to your shell environment.
Never paste your key into a chat or commit it. Rotate it in the console if exposed.

Loading the classifier provider does not register codemode. To opt into the
classifier-enhanced tool for one session with the built-in codemode extension disabled:

```fish
pi -e ~/.pi/agent/extensions/perplexity/classifier-codemode.ts --tools +codemode
```

With that wrapper loaded, **Perplexity v1.1 is the
executable default**: omit the model argument and call `models.classify(context)`.
An explicit `models.classify(model, context)` still uses that model. There is no
silent fallback if Perplexity is unavailable or a request fails.

Example script:

```js
const result = await models.classify({
  state: { message: "The build fails on every commit." },
  questions: {
    urgent: {
      type: "bool",
      instructions: "Does this issue block development?",
      criteria: { true: "Work is blocked", false: "Work can continue" },
    },
    team: {
      type: "choice",
      instructions: "Which team should investigate?",
      criteria: { build: "Build and CI failures", product: "Product behavior" },
    },
    severity: {
      type: "score",
      instructions: "How severe is the issue?",
      criteria: ["Minor", "Workaround exists", "Work is blocked"],
    },
  },
});
if (result.stopReason !== "stop") throw new Error(result.errorMessage);
text(result.answers);
const probability = result.answers.urgent.probability;
text({ route: probability >= 0.8 ? "urgent" : probability <= 0.2 ? "normal" : "review" });
```

The caller chooses thresholds. Leave a review band around uncertain results;
identical requests can produce slightly different probabilities.

## Classifier discovery and refresh

```js
// Formatted comparison of authenticated classifiers.
text(await models.getCapabilitiesOfType("classifier"));

// Existing structured catalog, enriched with default and capabilities fields.
text(await models.getAvailableOfType("classifier"));

// Restrict either method to one provider.
text(await models.getCapabilitiesOfType("classifier", "typesafe"));
```

API input types, context limits, and prices come from Pi's catalog. Benchmark
evidence comes from the community-maintained
[Jev Decision Index](https://huggingface.co/spaces/multimodalart/jev-decision-index),
using its published `data/index.json`, `data/v03.json`, and `data/vision.json`.
The report compares the five text categories side by side, separates public
scores from private same-skill and new-domain tests, and lists each vision
benchmark's public/private results. Category values are the index's published
combined scores on a /100 scale, not raw accuracy. It also includes calibration,
the tested version, source dates, and cache freshness. Checkpoint latency is not
a hosted API latency guarantee.

Individual text results are available in
`model.capabilities.benchmark.text.benchmarks`, keyed by the index's benchmark
ID. Each entry includes its name, category (`area`), metric, raw score,
chance-corrected score (`skill`), combined score, private equivalent, coverage,
language/task tracks, and index-exclusion status and notes. Numeric values retain
source units (usually 0–1); missing values remain `null`. `in_suite` is not used
as index membership: benchmarks such as RouterBench can belong to the suite
but be excluded from the overall score.

For example, inspect tool-choice and routing results rather than relying on
the overall score:

```js
const available = await models.getAvailableOfType("classifier");
text(available.map(model => ({
  model: `${model.provider}/${model.id}`,
  tools: Object.values(model.capabilities?.benchmark?.text?.benchmarks ?? {})
    .filter(benchmark => benchmark.area === "tools"),
})));
```

At session startup, the optional codemode wrapper reads
`~/.pi/agent/cache/classifiers/decision-index.json` and refreshes it in the
background if it is missing or at least 24 hours old. Startup never waits for
the network. `--offline` disables that startup refresh. Refresh requests have
a 15-second deadline and carry no API credentials, prompts, or classifier state.
Failed refreshes keep the last-good cache and expose their error in discovery.
Force a refresh with `/classifier-index-refresh`.

Reports are a snapshot taken at the start of each codemode call; the next call
sees newly refreshed data. Unknown or unbenchmarked models remain callable.
Jev's `jev-latest` is explicitly labeled as a floating alias to the tested Jev
version. Perplexity v1 never borrows v1.1's scores. Neither benchmark ranking nor
refresh changes the default classifier or establishes application thresholds.

### Runtime scope

The optional wrapper uses Pi's public `createCodemodeExtension()` factory. It keeps
Pi's native QuickJS sandbox, tool permissions, model dispatch, cancellation,
source options, rendering, and usage accounting. It adds the classifier API in
the script's scope, without changing the installed binary or relying on a prompt
preference. The user settings disable `builtin:codemode` to avoid a duplicate
registration warning; this wrapper still uses the built-in implementation.

These overloads apply to **codemode's `models` object**, not the SDK or
`ctx.modelRegistry.classify()`. Those lower-level APIs still require a model.
The codemode tool description documents the added methods automatically.

## Pi mapping and limits

- Pi's `bool` becomes Perplexity's `noul`; `noul` becomes `probability`.
- `choice` preserves the label, probabilities, and confidence.
- `score` exposes the expected level index and confidence, following Pi's
  classifier contract. Perplexity's extra score legend and probabilities are
  not part of that contract.
- Pi uses a JSON object for `state`. Wrap plain text as `{ text: "..." }`.
- Pass images as Pi image blocks in `images`. PNG, JPEG, and WebP are accepted;
  Pi's image helper resizes them to at most 1440 × 1440 before sending base64
  `image_url` parts. This also protects historical images from the tile limit.
- Requests are checked for 1–128 questions, 1–255 choice options, 2–10 score
  levels, and a 32 MiB body. The API enforces its input-token limit below 262,144.
- The default HTTP timeout is 30 seconds per attempt. Caller cancellation is
  preserved. Up to two retries honor `Retry-After` on rate limits and transient
  server errors; a server-requested wait above Pi's default 60-second cap is
  reported instead of retried early. Gateway timeouts (504) are not retried.
- `onPayload`, custom headers, custom `fetch`, timeout/retry options, and
  `onResponse` follow Pi conventions. Response hooks receive `x-request-id`
  for each attempt; errors include it when present. No payloads or keys are logged.
- Token usage and costs reach Pi's codemode/session accounting. Both models cost
  $0.02 per million input tokens, with free output and no request fee.

The organization-wide limit is 10 requests per second. This extension does not
coordinate traffic across Pi processes; throttle bulk callers as needed.

## Verify

There are no runtime dependencies outside Pi and built-in Node/Bun APIs.
The npm dependencies supply matching Pi types and test tooling only.

```fish
cd ~/.pi/agent/extensions/perplexity
npm ci --ignore-scripts
npm run check
npm run smoke
```

`check` runs TypeScript, mocked HTTP tests, image tests, and an offline test
through the installed Pi's real codemode bridge with both stored and environment
credentials, executable defaults, explicit overrides, unavailable defaults,
cache refresh failures, and benchmark discovery. There is no separate lint
command in this package. `smoke` uses the credentials saved by `/login` or
`PERPLEXITY_API_KEY` and makes one minimal real classifier request through the
installed Pi, with bounded retries.
It prints HTTP status, request ID, and result shape only.

References:
[Pi custom providers](/opt/pi-coding-agent/docs/custom-provider.md),
[Decisions quickstart](https://docs.perplexity.ai/docs/decisions/quickstart),
[API reference](https://docs.perplexity.ai/api-reference/decisions-post),
[pricing](https://docs.perplexity.ai/docs/getting-started/pricing).
