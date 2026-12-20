# Model context capacity

Lets you run long-context pi-ai models in their sweet spot by capping every
model's effective context window at a configurable working limit below its
advertised maximum. A large window is a capacity ceiling, not a target: a
smaller working window can better match a model's quality, latency, and cost
profile for your workload. The shipped automatic compaction then keeps
conversations inside the limit you chose, and the task continues without any
user action.

The plugin does not detect or benchmark a sweet spot for you; `contextWindow`
is an explicit user setting. The default `450000` is a starting point, not a
universal optimum.

To change the limit now, use **Context length** below and choose **Apply** — it
takes effect without disabling the bundle.

## What it does

- On activation it reads the `@deepseek-ai/dsh-llm-pi-ai` row from the profile
  configuration editor and caps each model's effective `contextWindow` at the
  configured value: a model whose window is above the cap is lowered to the cap,
  a model already at or below it keeps its window.
- Models that omit `contextWindow` are resolved through the running `llm`
  service first (`resolveModelInfo` / `listModels`), so windows inherited from
  the installed catalog or the route's `defaultContextWindow` are capped too.
  Such a model gets an explicit `contextWindow` while capped; a catalog route
  served without a `models` list gets a matching `modelOverrides` entry instead.
- When a window is reduced, the model's configured `maxTokens` (the completion
  reservation DSH subtracts from the window before pricing compaction pressure)
  is scaled by the same ratio, with a safety floor computed from the effective
  `dsh-compaction-basic` policy (top-level and per-model overrides are read
  from its mounted row; defaults are used when absent or malformed). Without
  this, a model whose `maxTokens` is close to its window would produce a
  compaction threshold below its retain budget and automatic compaction would
  reject itself.
- The original effective `contextWindow` and explicit `maxTokens` of every
  model the plugin records are written to a backup file beside the profile patch
  (`context-capacity-backup.json`, version 3 format, written atomically with
  mode 0600). Entries whose model originally had no explicit `contextWindow`
  carry `contextWindowInherited: true`; entries stored on a catalog route's
  `modelOverrides` carry `override: true`. Every cap is computed against the
  recorded originals, so changing the cap value never compounds and never
  raises a model above its original window. Version 1 and version 2 backup files
  are migrated on the next sync.
- When the cap is at or above a model's original window, a model not previously
  capped by the plugin is left untouched (its original `maxTokens` stays in
  place). A previously materialized field stays explicit at its original
  effective value until restore.
- The working limit is a volatile `Config` field. On the bundle's **Plugins**
  detail page the **Context length** input reads the shared settings form and
  **Apply** writes `contextWindow` to the profile. The loader updates the
  running field in place and emits `loader/volatile-update`; the plugin
  re-syncs without disabling or re-enabling the bundle. Valid values are whole
  numbers of at least 1; the default is `450000`.
- Every settled profile recomposition emits `app-boot/config-reload`; the
  plugin re-syncs after each one, so models added or edited after activation
  are capped automatically (after about a tenth of a second) and their original
  values are added to the backup.
- When the plugin is disabled or uninstalled it restores every recorded original
  window and completion cap through the configuration editor, removes
  materialized fields/`modelOverrides` entries it created, then deletes the
  backup file. Each entry is restored where the model currently lives, its
  route's `models` entry or its `modelOverrides` entry, so a route moved
  between the installed catalog and an explicit models list while the plugin
  was active still gets its originals back. The restore is deferred by about
  one second so a plugin restart (caused by a config change) cancels it and the
  successor re-caps against the intact backup; only a genuine disable or
  uninstall lets it run.
- Compression itself is DSH's shipped `dsh-compaction-basic`. Its pressure
  threshold is `floor(min(contextWindow * thresholdRatio, contextWindow -
  maxTokens - headroomTokens))`, with `maxTokens` treated as zero when no
  completion reservation is configured. With the shipped defaults (0.8 and 65536)
  and a 450k window that starts at 360k without a completion reservation, and
  lower (for example 328214 for xiaomi, 211664 for opencode-go) when a scaled
  `maxTokens` is present. This is DSH's normal behavior.

## Configuration

| Field | Meaning |
|---|---|
| `contextWindow` | The working limit in tokens (default `450000`). Every pi-ai model whose effective window exceeds it is lowered to this value and its `maxTokens` is scaled to match. |

Open the bundle's page under **Plugins**, enter the working limit in
**Context length**, and choose **Apply**. The input is prefilled with the
current value. Applying writes the volatile `contextWindow` setting and the
plugin re-caps the active models without disabling or re-enabling the bundle.

Writing an id-targeted override such as the following in the profile's
`cordis.patch.yml` also works:

```yaml
- id: context-capacity
  config:
    contextWindow: 300000
```

Where the sweet spot lies depends on the model, workload, and how much history
you want DSH to retain before compaction. The plugin neither measures output
quality nor auto-tunes this value; tune `contextWindow` to the working limit you
observe for your use case.

## Limits

- pi-ai routes only; models listed on the DeepSeek account and api-key adapters
  keep their own capacities.
- Resolving models without an explicit `contextWindow` requires the `llm`
  service (and, for a catalog route, a credential so its catalog can be
  listed). Without it, or when a model cannot be resolved, that model is left
  unchanged and no backup entry is created for it; the next sync retries.
- A model whose window or `maxTokens` you change by hand while the plugin is
  active is returned to the cap computed from the recorded original value on the
  next sync; uninstall restores the recorded original values (including removing
  a `contextWindow` the plugin materialized on an inherited model).
- If the backup file is deleted by hand while windows are already capped, the
  original values can no longer be recovered; a later sync would record the
  capped values as originals. Do not delete the backup file.
- The backup key is the route and model id joined by a NUL character, stored in
  JSON as `\u0000`.
- The restore runs about one second after the recomposition that disables or
  removes the plugin. If the app quits within that second, the restore is
  skipped; re-enable and disable once more (the backup is still there) or set the
  original windows and `maxTokens` back by hand.
- `maxTokens` scaling reads the `dsh-compaction-basic` row's `thresholdRatio`,
  `headroomTokens`, `retainRatio`, `retainTokens`, and `modelPolicies` when it is
  mounted; otherwise it assumes DSH's defaults (0.8, 65536, 0.16). A window too
  small for the effective policy to satisfy retain < threshold cannot be made
  safe by lowering `maxTokens`; the plugin falls back to the default 80000-token
  message budget. Fields are read as `dsh-compaction-basic` accepts them,
  including a zero `headroomTokens` or `retainTokens`; a scope that sets both
  `retainRatio` and `retainTokens` is invalid in DSH and falls back to the
  defaults here.
- When restore cannot reach a recorded model because its route is no longer
  present (renamed or removed) or the current row has an unexpected shape, the
  reachable originals are restored, a warning names the unreachable entries,
  and the backup file is kept instead of deleted. Add the route back or recover
  those originals from the backup file by hand. Models you deleted stay
  deleted and do not hold the backup back.
- Requires DSH `^0.3.0-rc.3`.
