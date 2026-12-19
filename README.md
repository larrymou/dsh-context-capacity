# dsh-context-capacity

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH)
bundle that caps every pi-ai model's effective context window at one
configurable value and scales its configured completion reservation
(`maxTokens`) to match. DSH's shipped automatic compaction then stays inside
the configured limit, with no manual action during a conversation.

Requires DSH `^0.3.0-rc.3`.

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
- Records each original value in `context-capacity-backup.json` beside the
  profile patch (mode `0600`) and restores it when the plugin is disabled or
  uninstalled. A route that moves between a catalog and an explicit `models`
  list while the plugin is active still gets its originals back.
- Re-syncs after profile recomposition, so models added or edited later are
  capped as well.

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
| `contextWindow` | Context-window cap in tokens. Default: `450000`. |

Override the default in the profile's `cordis.patch.yml`:

```yaml
- id: context-capacity
  config:
    contextWindow: 300000
```

Change the value in the plugin's row and re-enable the plugin (or trigger a
profile recomposition) to apply a new cap. The cap is always computed from the
recorded originals, so changing it never compounds.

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
