# dsh-context-capacity

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH)
bundle for running long-context pi-ai models in their **sweet spot**.

Many models advertise a 1M-token context window, but a large maximum does not
mean every task is at its best when that space is filled. The sweet spot — the
working range where quality, latency, and cost suit your model and workload —
often sits well below the advertised ceiling.

`dsh-context-capacity` turns that sweet spot into a setting. Choose a working
limit for the effective context window, and DSH's shipped automatic compaction
keeps conversations inside it. The plugin caps every pi-ai model's effective
`contextWindow` at `contextWindow` (default `450000`) and scales its configured
completion reservation (`maxTokens`) to match. The cap is explicit,
user-controlled tuning, not automatic sweet-spot detection.

Requires DSH `^0.3.0-rc.3`.

## Why choose a working limit?

An advertised 1M-token window is a capacity ceiling, not a target. Sending more
history can help, but it can also add irrelevant context, latency, and cost;
where the balance feels best depends on the model and the task. This plugin
gives you a simple, deterministic control for that trade-off:

- Set `contextWindow` to the working limit you want for your models.
- DSH's automatic compaction triggers inside that limit instead of letting the
  effective window grow toward the model's advertised maximum.
- The plugin scales `maxTokens` and enforces a compaction-safe message budget,
  so lowering the limit does not leave automatic compaction unable to run.

There is no single universal sweet spot, and the plugin does not choose one for
you. The `450000` default is a starting point; tune `contextWindow` for your
model and workload.

## What it does

- Caps each `dsh-llm-pi-ai` model's effective `contextWindow` at
  `contextWindow` (default `450000`). Models already at or below the cap keep
  their window.
- Resolves inherited windows through the running `llm` service as well, so
  models that rely on the installed catalog or a route's
  `defaultContextWindow` are covered.
- Scales an explicitly configured `maxTokens` with the window and keeps a
  safety floor derived from the effective `dsh-compaction-basic` policy, so
  lowering the window cannot leave the compaction retain budget at or above
  its pressure threshold.
- Re-reads a limit changed on the bundle's **Plugins** detail page. Enter a
  value under **Context length** and choose **Apply**; the active models are
  re-capped in place, without disabling or re-enabling the bundle.
- Records each original value in `context-capacity-backup.json` beside the
  profile patch (mode `0600`) and restores it when the plugin is disabled or
  uninstalled. A route that moves between a catalog and an explicit `models`
  list while the plugin is active still gets its originals back.
- Re-syncs after profile recomposition or a live **Apply**, so models added or
  edited later are capped as well.

The full behavior, backup format, configuration precedence, and limitations
are documented in [docs/DETAIL.md](docs/DETAIL.md).

## Install

This package is a DSH bundle. In a DSH profile with `plugin_manager`, install
it from the registry with target `dsh-context-capacity`, or install a local
checkout from **Plugins → Add plugin**. Installing a local directory links the
checkout, so later edits take effect on the next profile recomposition.

The bundle inserts the `context-capacity` row. Only pi-ai routes are managed;
other adapters keep their own capacities.

## Configuration

| Field | Meaning |
|---|---|
| `contextWindow` | Effective context-window cap in tokens — your working limit. Default: `450000`. |

Open the bundle's page under **Plugins**, edit **Context length**, and choose
**Apply**. The field shows the current limit and accepts a whole number of at
least `1`. Applying it writes the volatile `contextWindow` setting and re-caps
the active models without disabling or re-enabling the bundle. The cap is
always computed from the recorded originals, so changing it never compounds.

You can also override the default in the profile's `cordis.patch.yml`:

```yaml
- id: context-capacity
  config:
    contextWindow: 300000
```

To find a starting point, pick a limit around the range where your model still
performs well for typical conversations and try a few values. The best setting
depends on the model, task, and how much history you want DSH to retain before
compaction; the plugin does not benchmark models or auto-tune this value.

## Backup and restore

The plugin stores originals in `context-capacity-backup.json` beside the
profile's patch file. Do not delete that file while windows are capped:
without it the originals cannot be recovered automatically.

Disabling or uninstalling restores the recorded originals and removes the
backup about one second after the recomposition settles. If the app quits in
that window, the backup remains; re-enable and disable the plugin once more.
If a recorded route is gone (renamed or removed) or a current row has an
unexpected shape, restore keeps the backup and logs a warning naming the
unreachable entries instead of silently discarding them.

## Limits

See [docs/DETAIL.md](docs/DETAIL.md#limits) for the complete list. In short:

- pi-ai routes only;
- resolving inherited windows needs the `llm` service (and, for a catalog
  route, its credential); unresolved or failed models are retried next sync;
- automatic restore depends on the backup file surviving until disable or
  uninstall.

## License

[MIT](LICENSE)
