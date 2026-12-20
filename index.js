/**
 * Lets long-context pi-ai models run in their sweet spot by capping every
 * model's effective context window at one configurable, lower working limit.
 * The shipped automatic compaction then keeps conversations inside that limit,
 * so the task continues without any user action. The limit is an explicit user
 * setting, not an automatically detected optimum.
 *
 * Capping a window also scales the model's configured completion cap
 * (`maxTokens`) by the same ratio, and leaves enough message budget for the
 * effective compaction thresholds. Without that, capping a model whose
 * `maxTokens` is close to its window makes the compaction threshold collapse
 * below its retain budget and compaction rejects every attempt. The original
 * `contextWindow` and `maxTokens` of every model the plugin touches are recorded
 * in a backup file beside the profile patch. On disable or uninstall it restores
 * those originals through the configuration editor and removes the backup, so the
 * profile returns to its pre-plugin state. Entries whose route is gone or whose
 * current row cannot be patched are reported and keep the backup instead of
 * being silently dropped. The restore runs just after the
 * recomposition that removed the plugin has settled, never inside it: awaiting a
 * config write from the plugin's own disposal would wait for the HMR operation
 * queue to drain, and that queue cannot drain until the disposal returns — a
 * deadlock. Service references are captured at activation because a disposed
 * fiber's context may no longer resolve services, while the services themselves
 * outlive the plugin. The restore is deferred by a short delay so a plugin
 * restart (a config change) cancels it and its successor re-caps against the
 * intact backup; only a genuine disable or uninstall lets it run.
 *
 * The working limit is the volatile Config field edited from the bundle detail
 * page. Settings writes update its stable reference in place, so the same fiber
 * re-reads the new value and caps again without losing the backup. Every profile
 * recomposition ends with an `app-boot/config-reload` event, and live limit
 * changes end with `loader/volatile-update`; the plugin re-syncs after either.
 * Both listeners are owned by the plugin's fiber and removed when it unloads.
 *
 * Models that omit `contextWindow` are resolved through the `llm` service so
 * catalog and route-default windows are capped too. Routes that serve the
 * installed catalog (no non-empty `models` list) are capped through their
 * `modelOverrides` entries. A model whose original configuration had no explicit
 * `contextWindow` gets one materialized while capped and loses that field again
 * on restore.
 *
 * All config-writing operations run through one module-level queue, in schedule
 * order, across plugin instances, so a restore and a re-cap cannot interleave.
 *
 * DSH has no runtime seam to override a model's capacity without changing
 * config, so the cap is applied through the profile configuration editor. A write
 * that lands inside an HMR transaction is retried after leaving the transaction
 * through HMR's AsyncLocalStorage store.
 */

import Schema from '@deepseek-ai/schemastery'

const PI_AI_ROW = '@deepseek-ai/dsh-llm-pi-ai'
const COMPACTION_ROW = '@deepseek-ai/dsh-compaction-basic'
const BACKUP_FILENAME = 'context-capacity-backup.json'
const BACKUP_VERSION = 3
const DEFAULT_LIMIT = 450000
/** Coalesces bursts of recompletions (for example a file watcher firing twice)
 * into a single sync; still imperceptible to the user. */
const SYNC_DEBOUNCE_MS = 100
/** How long a disposal waits before restoring. A restart re-initializes within
 * the same recomposition, milliseconds after disposal, and cancels the pending
 * restore; a genuine disable or uninstall leaves it to run. */
const RESTORE_DELAY_MS = 1000
/** Fallback when the compaction policy cannot be read or is malformed. DSH's
 * shipped defaults (thresholdRatio 0.8, headroomTokens 65536, retainRatio 0.16)
 * need a message budget above roughly 78020 tokens for the computed retain
 * budget to stay below the pressure threshold. Keep a little margin. */
const MIN_MESSAGE_BUDGET = 80000

/** The disposal's pending restore, module-scoped so the successor fiber can
 * cancel it. Only one plugin instance is active at a time, so one handle is
 * enough; a restore that already started runs to completion on the queue. */
let pendingRestore = null

/** Serializes config-writing operations across plugin instances. A restarting
 * plugin disposes and re-initializes as separate fibers, and a debounced sync
 * from an earlier recomposition can outlive both; the queue runs every operation
 * to completion in schedule order so a restore and a re-cap cannot interleave.
 * A failing operation does not poison the queue. */
let configOps = Promise.resolve()
function enqueueConfigOp(operation) {
  const result = configOps.then(operation, operation)
  configOps = result.then(() => undefined, () => undefined)
  return result
}

/** configEditor persists a row through `hmr.runExclusive`, which rejects while an
 * HMR transaction is open. Run directly when the context is clean; on a nesting
 * rejection, leave the transaction through HMR's AsyncLocalStorage and retry. */
async function writeConfigRow(editor, hmr, entry, change) {
  try {
    await editor.editRow(entry, change)
  } catch (error) {
    const nested = error instanceof Error && /HMR transactions cannot be nested/.test(error.message)
    if (!nested) throw error
    if (hmr === undefined || hmr.executing === undefined || typeof hmr.executing.exit !== 'function') throw error
    await hmr.executing.exit(() => editor.editRow(entry, change))
  }
}

/** Resolve the configured cap with the documented default, rejecting values the
 * compaction system could not use. */
function resolveLimit(config) {
  let value = config?.contextWindow
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') value = value.get()
  value ??= DEFAULT_LIMIT
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('context-capacity: contextWindow must be an integer >= 1')
  }
  return value
}

function modelKey(route, modelId) {
  return `${route}\u0000${modelId}`
}

function emptyBackup() {
  return { version: BACKUP_VERSION, models: {} }
}

/** Validate entries read from disk so a hand-edited or partially written backup
 * can never feed a non-integer window or completion cap into the editor.
 * `contextWindowInherited` marks a model whose original config had no explicit
 * contextWindow; `override` marks an entry stored on the route's modelOverrides
 * rather than in its models list. */
function normalizeBackup(models) {
  const normalized = {}
  for (const [key, value] of Object.entries(models)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const { contextWindow, maxTokens } = value
    if (!Number.isInteger(contextWindow) || contextWindow < 1) continue
    const entry = { contextWindow }
    if (Number.isInteger(maxTokens) && maxTokens > 0) entry.maxTokens = maxTokens
    if (value.contextWindowInherited === true) entry.contextWindowInherited = true
    if (value.override === true) entry.override = true
    normalized[key] = entry
  }
  return { version: BACKUP_VERSION, models: normalized }
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

/** Resolve the compaction policy fields for one exact target, mirroring
 * dsh-compaction-basic's default -> top-level -> modelPolicies precedence.
 * Malformed values fall back to the shipped defaults instead of disabling the
 * safety calculation. */
function compactionPolicy(compaction, route, modelId) {
  const defaults = { thresholdRatio: 0.8, headroomTokens: 65536, retainTokens: undefined, retainRatio: 0.16 }
  const config = compaction !== null && typeof compaction === 'object' && !Array.isArray(compaction) ? compaction : {}
  const policies = Array.isArray(config.modelPolicies) ? config.modelPolicies : []
  const override = policies.find((policy) => (
    policy !== null && typeof policy === 'object' && policy.provider === route && policy.model === modelId
  )) ?? {}
  // compaction-basic rejects a scope that sets both retention forms; treat
  // such a row as malformed and fall back to the shipped defaults below.
  if (override.retainTokens !== undefined && override.retainRatio !== undefined) return defaults
  if (config.retainTokens !== undefined && config.retainRatio !== undefined) return defaults
  const thresholdRatio = finiteNumber(override.thresholdRatio) ?? finiteNumber(config.thresholdRatio) ?? defaults.thresholdRatio
  const headroomTokens = nonNegativeInteger(override.headroomTokens) ?? nonNegativeInteger(config.headroomTokens) ?? defaults.headroomTokens
  let retainTokens = nonNegativeInteger(override.retainTokens)
  let retainRatio = finiteNumber(override.retainRatio)
  if (retainTokens === undefined && retainRatio === undefined) {
    retainTokens = nonNegativeInteger(config.retainTokens)
    if (retainTokens === undefined) retainRatio = finiteNumber(config.retainRatio) ?? defaults.retainRatio
  }
  if (!(thresholdRatio > 0 && thresholdRatio <= 1)) return defaults
  if (retainTokens === undefined && !(retainRatio > 0 && retainRatio < thresholdRatio)) return defaults
  return { thresholdRatio, headroomTokens, retainTokens, retainRatio }
}

/** Smallest message budget that keeps dsh-compaction-basic's
 * `retainTokens < thresholdTokens` invariant for this policy/window, or
 * undefined when no budget can satisfy it. */
function minimumMessageBudget(compaction, route, modelId, contextWindow) {
  const policy = compactionPolicy(compaction, route, modelId)
  const thresholdCap = Math.floor(contextWindow * policy.thresholdRatio)
  let message
  if (policy.retainTokens !== undefined) {
    if (policy.retainTokens >= thresholdCap) return undefined
    message = policy.headroomTokens + policy.retainTokens + 1
  } else {
    const ratio = policy.retainRatio
    message = Math.floor(policy.headroomTokens / (1 - ratio)) + 1
  }
  if (message > contextWindow) return undefined
  const retainTokens = policy.retainTokens ?? Math.floor(policy.retainRatio * message)
  const thresholdTokens = Math.floor(Math.min(
    contextWindow * policy.thresholdRatio,
    message - policy.headroomTokens,
  ))
  return retainTokens < thresholdTokens ? message : undefined
}

/** Apply the cap to one model config entry (a `models` entry or a
 * `modelOverrides` value). `original` holds the first-seen values from backup;
 * `current` is the live row config and is never mutated. */
function applyEntryCap(current, original, limit, route, modelId, compaction) {
  let next = current
  const cappedContext = Math.min(original.contextWindow, limit)
  if (current.contextWindow !== cappedContext) {
    next = { ...next, contextWindow: cappedContext }
  }
  if (typeof original.maxTokens === 'number' && typeof current.maxTokens === 'number') {
    let expectedMaxTokens = original.maxTokens
    if (cappedContext < original.contextWindow) {
      // Scale the completion reservation with the window, and leave enough
      // message budget for the effective compaction policy.
      const proportional = Math.floor((original.maxTokens * cappedContext) / original.contextWindow)
      const safetyBudget = minimumMessageBudget(compaction, route, modelId, cappedContext) ?? MIN_MESSAGE_BUDGET
      const safetyCap = Math.max(1, cappedContext - safetyBudget)
      expectedMaxTokens = Math.max(1, Math.min(original.maxTokens, proportional, safetyCap))
    }
    if (current.maxTokens !== expectedMaxTokens) {
      next = { ...next, maxTokens: expectedMaxTokens }
    }
  }
  return next
}

/** Cap every pi-ai model against its recorded original. Handles explicit
 * `models` lists, models that inherit their window from the catalog or route
 * default (`resolvedWindows`), and catalog routes capped through
 * `modelOverrides`. Returns a new config and whether anything changed; `backup`
 * is mutated in place. */
function capConfig(config, limit, backup, resolvedWindows = new Map(), compaction = {}) {
  const providers = { ...(config.providers ?? {}) }
  const modelsByKey = backup.models
  let changed = false
  for (const [route, profile] of Object.entries(providers)) {
    if (profile === null || typeof profile !== 'object') continue

    if (Array.isArray(profile.models) && profile.models.length > 0) {
      let routeChanged = false
      const models = profile.models.map((model) => {
        if (model === null || typeof model !== 'object' || typeof model.id !== 'string') return model
        const key = modelKey(route, model.id)
        let original = modelsByKey[key]
        const explicit = typeof model.contextWindow === 'number'
        if (original === undefined) {
          if (explicit) {
            original = { contextWindow: model.contextWindow }
            modelsByKey[key] = original
          } else {
            const resolved = resolvedWindows.get(key)
            if (!Number.isInteger(resolved) || resolved <= 0 || resolved <= limit) return model
            original = { contextWindow: resolved, contextWindowInherited: true }
            modelsByKey[key] = original
          }
        }
        if (typeof model.maxTokens === 'number' && original.maxTokens === undefined) {
          original.maxTokens = model.maxTokens
        }
        const next = applyEntryCap(model, original, limit, route, model.id, compaction)
        if (next === model) return model
        routeChanged = true
        return next
      })
      if (routeChanged) {
        providers[route] = { ...profile, models }
        changed = true
      }
      continue
    }

    // A route without a non-empty models list serves the installed catalog.
    // Compose its explicit modelOverrides values and the resolved catalog
    // windows into candidate ids.
    const overridesSource = profile.modelOverrides
    const overrides = overridesSource !== null && typeof overridesSource === 'object' && !Array.isArray(overridesSource)
      ? overridesSource
      : undefined
    const ids = new Set()
    if (overrides !== undefined) {
      for (const [modelId, override] of Object.entries(overrides)) {
        if (override === null || typeof override !== 'object') continue
        if (typeof override.contextWindow === 'number' || modelsByKey[modelKey(route, modelId)] !== undefined) {
          ids.add(modelId)
        }
      }
    }
    const prefix = `${route}\u0000`
    for (const [key, entry] of Object.entries(modelsByKey)) {
      if (key.startsWith(prefix) && entry.override === true) ids.add(key.slice(prefix.length))
    }
    for (const key of resolvedWindows.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length))
    }
    if (ids.size === 0) continue

    let routeChanged = false
    let nextOverrides
    for (const modelId of ids) {
      const key = modelKey(route, modelId)
      let original = modelsByKey[key]
      let current = overrides?.[modelId]
      if (current === null || typeof current !== 'object' || Array.isArray(current)) current = undefined
      if (original === undefined) {
        if (typeof current?.contextWindow === 'number') {
          original = { contextWindow: current.contextWindow, override: true }
          modelsByKey[key] = original
        } else {
          const resolved = resolvedWindows.get(key)
          if (!Number.isInteger(resolved) || resolved <= 0 || resolved <= limit) continue
          original = { contextWindow: resolved, contextWindowInherited: true, override: true }
          modelsByKey[key] = original
        }
      }
      if (original.override !== true) continue
      // A model without an override yet, or one whose override was removed while
      // the plugin runs, still needs its catalog window capped.
      current ??= {}
      if (typeof current.maxTokens === 'number' && original.maxTokens === undefined) {
        original.maxTokens = current.maxTokens
      }
      const next = applyEntryCap(current, original, limit, route, modelId, compaction)
      if (next !== current) {
        nextOverrides ??= { ...(overrides ?? {}) }
        nextOverrides[modelId] = next
        routeChanged = true
      }
    }
    if (routeChanged) {
      providers[route] = { ...profile, modelOverrides: nextOverrides }
      changed = true
    }
  }
  return { config: { ...config, providers }, changed }
}

/** Restore every backed-up model's original window and completion cap where
 * the model now lives: its route's `models` entry when the route lists it,
 * otherwise that route's `modelOverrides` entry. This follows a route that
 * moved between the installed catalog and an explicit models list while the
 * plugin was active. Models the user removed from a surviving route stay
 * removed. A model whose original config had no explicit contextWindow loses
 * the materialized field again. When the original had no configured maxTokens
 * the field is left as is. Returns the keys restore could not reach because
 * their route is gone or their current row has an unexpected shape; the caller
 * keeps the backup then. */
function restoreConfig(config, backup) {
  const providers = { ...(config.providers ?? {}) }
  let changed = false
  const unrestored = []
  for (const [key, entry] of Object.entries(backup.models)) {
    const split = key.indexOf('\u0000')
    if (split < 0) {
      unrestored.push(key)
      continue
    }
    const route = key.slice(0, split)
    const modelId = key.slice(split + 1)
    const profile = providers[route]
    if (profile === undefined) {
      unrestored.push(key)
      continue
    }
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
      unrestored.push(key)
      continue
    }

    if (Array.isArray(profile.models) && profile.models.length > 0) {
      const listed = profile.models.some((model) => (
        model !== null && typeof model === 'object' && !Array.isArray(model) && model.id === modelId
      ))
      if (!listed) continue
      let routeChanged = false
      const models = profile.models.map((model) => {
        if (model === null || typeof model !== 'object' || Array.isArray(model) || model.id !== modelId) return model
        let next = model
        if (entry.contextWindowInherited === true) {
          if (Object.prototype.hasOwnProperty.call(next, 'contextWindow')) {
            const { contextWindow: _omitted, ...rest } = next
            next = rest
          }
        } else if (next.contextWindow !== entry.contextWindow) {
          next = { ...next, contextWindow: entry.contextWindow }
        }
        if (typeof entry.maxTokens === 'number' && next.maxTokens !== entry.maxTokens) {
          next = { ...next, maxTokens: entry.maxTokens }
        }
        if (next === model) return model
        routeChanged = true
        return next
      })
      if (routeChanged) {
        providers[route] = { ...profile, models }
        changed = true
      }
      continue
    }

    const source = profile.modelOverrides
    if (source !== undefined && (source === null || typeof source !== 'object' || Array.isArray(source))) {
      unrestored.push(key)
      continue
    }
    const overrides = source ?? {}
    const current = overrides[modelId]
    if (current !== undefined && (current === null || typeof current !== 'object' || Array.isArray(current))) {
      unrestored.push(key)
      continue
    }
    // An entry recorded on a models list has no override to restore unless the
    // route still carries one for that model; never invent one on a catalog route.
    if (current === undefined && entry.override !== true) continue
    if (current === undefined && entry.contextWindowInherited === true && typeof entry.maxTokens !== 'number') continue
    const next = current === undefined ? {} : { ...current }
    let entryChanged = false
    if (entry.contextWindowInherited === true) {
      if (Object.prototype.hasOwnProperty.call(next, 'contextWindow')) {
        delete next.contextWindow
        entryChanged = true
      }
    } else if (next.contextWindow !== entry.contextWindow) {
      next.contextWindow = entry.contextWindow
      entryChanged = true
    }
    if (typeof entry.maxTokens === 'number' && next.maxTokens !== entry.maxTokens) {
      next.maxTokens = entry.maxTokens
      entryChanged = true
    }
    if (!entryChanged) continue
    const nextOverrides = { ...overrides }
    if (Object.keys(next).length === 0) delete nextOverrides[modelId]
    else nextOverrides[modelId] = next
    providers[route] = { ...profile, modelOverrides: nextOverrides }
    changed = true
  }
  return { config: { ...config, providers }, changed, unrestored }
}

/** Resolve the effective context window of every model that lacks an explicit
 * one and has no backup we could read it from. Uses the running pi-ai adapter's
 * metadata, which also covers installed-catalog windows and route defaults.
 * Resolution failures leave that model untouched and are retried next sync. */
async function resolveEffectiveWindows(llm, config, backup, warn, resolved) {
  const windows = new Map()
  if (llm === undefined || llm === null) return windows
  const providers = config !== null && typeof config === 'object' ? config.providers : undefined
  if (providers === null || typeof providers !== 'object') return windows
  const resolveOne = async (route, modelId) => {
    const key = modelKey(route, modelId)
    try {
      const info = await llm.resolveModelInfo(route, modelId)
      const window = info?.context?.contextWindow
      if (Number.isInteger(window) && window > 0) {
        windows.set(key, window)
        resolved?.(key)
      }
    } catch (error) {
      warn(key, error)
    }
  }
  for (const [route, profile] of Object.entries(providers)) {
    if (profile === null || typeof profile !== 'object') continue
    const models = Array.isArray(profile.models) ? profile.models : []
    if (models.length > 0) {
      for (const model of models) {
        if (model === null || typeof model !== 'object' || typeof model.id !== 'string') continue
        if (typeof model.contextWindow === 'number') continue
        if (backup.models[modelKey(route, model.id)] !== undefined) continue
        await resolveOne(route, model.id)
      }
      continue
    }
    let advertised
    try {
      advertised = await llm.listModels(route)
    } catch (error) {
      warn(`${route}\u0000*`, error)
      continue
    }
    resolved?.(`${route}\u0000*`)
    if (!Array.isArray(advertised)) continue
    for (const item of advertised) {
      const modelId = item !== null && typeof item === 'object' ? item.id : undefined
      if (typeof modelId !== 'string' || modelId.length === 0) continue
      const overrideSource = profile.modelOverrides
      const override = overrideSource !== null && typeof overrideSource === 'object' && !Array.isArray(overrideSource)
        ? overrideSource[modelId]
        : undefined
      if (override !== null && typeof override === 'object' && typeof override.contextWindow === 'number') continue
      if (backup.models[modelKey(route, modelId)] !== undefined) continue
      await resolveOne(route, modelId)
    }
  }
  return windows
}

/** The compaction plugin's configured overrides, if its row is mounted. */
function readCompactionConfig(editor) {
  const row = editor.entries().find((candidate) => candidate.options.name === COMPACTION_ROW)
  const config = row?.options.config
  return config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
}

async function readBackup(filePath) {
  if (filePath === undefined) return { backup: emptyBackup(), legacy: false }
  const fs = await import('node:fs')
  let text
  try {
    text = await fs.promises.readFile(filePath, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { backup: emptyBackup(), legacy: false }
    }
    throw error
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new Error(`context-capacity: backup file is not valid JSON (${filePath}): ${error.message}`, { cause: error })
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`context-capacity: backup file is not a JSON object: ${filePath}`)
  }
  if (Object.prototype.hasOwnProperty.call(data, 'version')) {
    const supported = data.version === 2 || data.version === BACKUP_VERSION
    if (!supported || data.models === null || typeof data.models !== 'object' || Array.isArray(data.models)) {
      throw new Error(`context-capacity: unsupported backup file format: ${filePath}`)
    }
    return { backup: normalizeBackup(data.models), legacy: data.version !== BACKUP_VERSION }
  }
  // Version 1 stored a flat { [route\0model]: contextWindow } map. Keep those
  // original windows; the next sync records maxTokens from the still-original
  // model configuration and rewrites the file in the current version.
  const legacyModels = {}
  for (const [key, value] of Object.entries(data)) {
    if (Number.isInteger(value) && value > 0) legacyModels[key] = { contextWindow: value }
  }
  return { backup: { version: BACKUP_VERSION, models: legacyModels }, legacy: true }
}

async function writeBackup(filePath, backup) {
  if (filePath === undefined) return
  const fs = await import('node:fs')
  const text = `${JSON.stringify({ version: BACKUP_VERSION, models: backup.models }, null, 2)}\n`
  const temporary = `${filePath}.${process.pid}.tmp`
  try {
    await fs.promises.writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
    await fs.promises.rename(temporary, filePath)
  } catch (error) {
    try { await fs.promises.unlink(temporary) } catch {}
    throw error
  }
}

async function removeBackup(filePath) {
  if (filePath === undefined) return
  const fs = await import('node:fs')
  try {
    await fs.promises.unlink(filePath)
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return
    throw error
  }
}

export default class ContextCapacity {
  static inject = ['configEditor']
  static Config = Schema.object({
    contextWindow: Schema.number().step(1).min(1).default(DEFAULT_LIMIT)
      .description('Working context-window limit in tokens for every pi-ai model.').volatile(),
  })

  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.limit = undefined
    this.stopped = false
    this.resolveWarnings = new Map()
  }

  /** Cordis starts a class plugin through its `Symbol.for('cordis.init')` hook;
   * this bundle imports nothing, so the symbol is taken from the global registry. */
  async *[Symbol.for('cordis.init')]() {
    this.limit = resolveLimit(this.config)
    // Capture the services this plugin needs. The restore disposer below runs
    // after this fiber is disposed, when its context may no longer resolve
    // services; the captured references stay valid because configEditor and hmr
    // outlive this plugin.
    const editor = this.ctx.get('configEditor')
    const hmr = this.ctx.get('hmr')
    // Optional: without the llm service only models that declare an explicit
    // contextWindow can be capped. Each sync reads the service again, so one
    // that appears after activation is picked up without a restart.
    const llm = this.ctx.get('llm')
    const logger = this.ctx.logger
    if (llm === undefined) {
      logger.warn('context-capacity: the llm service is unavailable; models without an explicit contextWindow cannot be resolved or capped')
    }
    if (editor === undefined) {
      logger.warn('context-capacity: configEditor is unavailable; the context limit was not applied')
      yield () => {}
      return
    }
    // A restart re-initializes right after disposal; cancel any restore the
    // disposal deferred so the successor re-caps against the intact backup.
    if (pendingRestore !== null) {
      clearTimeout(pendingRestore)
      pendingRestore = null
    }
    const sync = () => {
      if (this.stopped) return
      void this.synchronize(editor, hmr, logger, this.ctx.get('llm')).catch((error) => logger.error(error))
    }
    // Reconciling the Loader tree must not happen while another plugin is still
    // starting, so the first sync runs after the current startup turn settles.
    const timer = setTimeout(sync, 0)
    // Every settled recomposition emits `app-boot/config-reload`; re-sync then,
    // so models added or edited after activation are capped automatically. The
    // event service is shared and the listener is owned by this fiber, so it is
    // removed when the plugin unloads. Debounce coalesces event bursts; the
    // stopped flag keeps a pending sync from re-capping after the restore.
    let debounce
    const onReload = () => {
      clearTimeout(debounce)
      debounce = setTimeout(sync, SYNC_DEBOUNCE_MS)
    }
    const off = this.ctx.on('app-boot/config-reload', onReload)
    const offVolatile = this.ctx.on('loader/volatile-update', onReload)
    yield () => {
      this.stopped = true
      clearTimeout(timer)
      clearTimeout(debounce)
      try { off() } catch { /* the fiber teardown already removed the listener */ }
      try { offVolatile() } catch { /* the fiber teardown already removed the listener */ }
      // Disable or uninstall. The recomposition disposing this plugin holds the
      // HMR operation queue; awaiting a config write here would wait for that
      // queue to drain, which cannot happen until this disposer returns. Defer
      // the restore outside the current transaction and return immediately: a
      // successor fiber cancels the pending restore (a restart), and otherwise
      // the timer fires after the recomposition settles and repairs the row. The
      // module queue orders the restore against any sync queued after it.
      const schedule = () => {
        if (pendingRestore !== null) clearTimeout(pendingRestore)
        pendingRestore = setTimeout(() => {
          pendingRestore = null
          void this.restore(editor, hmr, logger).catch((error) => logger.error(error))
        }, RESTORE_DELAY_MS)
      }
      if (hmr !== undefined && hmr.executing !== undefined && typeof hmr.executing.exit === 'function') {
        hmr.executing.exit(schedule)
      } else {
        schedule()
      }
    }
  }

  /** The backup lives beside the profile patch so it is per-profile and durable. */
  backupPath(editor) {
    const documentPath = editor?.documentPath
    if (typeof documentPath !== 'string' || documentPath === '') return undefined
    const split = Math.max(documentPath.lastIndexOf('/'), documentPath.lastIndexOf('\\'))
    if (split < 0) return undefined
    return `${documentPath.slice(0, split + 1)}${BACKUP_FILENAME}`
  }

  findEntry(editor, logger, consequence = 'the context limit was not applied') {
    const entry = editor.entries().find((candidate) => candidate.options.name === PI_AI_ROW)
    if (entry === undefined) {
      logger.warn(`context-capacity: the ${PI_AI_ROW} row is not mounted; ${consequence}`)
    }
    return entry
  }

  warnResolution(key, error, logger) {
    const detail = error instanceof Error ? error.message : String(error)
    if (this.resolveWarnings.get(key) === detail) return
    this.resolveWarnings.set(key, detail)
    logger.warn(`context-capacity: could not resolve the effective context window for ${key.replace('\u0000', '/')}: ${detail}`)
  }

  synchronize(editor, hmr, logger, llm) {
    return enqueueConfigOp(() => this.synchronizeNow(editor, hmr, logger, llm))
  }

  async synchronizeNow(editor, hmr, logger, llm) {
    // The limit is a volatile field: read its latest snapshot for every sync.
    const limit = resolveLimit(this.config)
    this.limit = limit
    let entry = this.findEntry(editor, logger)
    if (entry === undefined) return
    const backupPath = this.backupPath(editor)
    if (backupPath === undefined) {
      logger.warn('context-capacity: cannot locate the profile directory for the backup file; the context limit was not applied')
      return
    }
    const loaded = await readBackup(backupPath)
    const { backup } = loaded
    const before = JSON.stringify(backup.models)
    const warn = (key, error) => this.warnResolution(key, error, logger)
    const resolvedWindows = await resolveEffectiveWindows(
      llm, entry.options.config ?? {}, backup, warn, (key) => this.resolveWarnings.delete(key),
    )
    const compaction = readCompactionConfig(editor)
    // Re-read the entry/config after the awaits above so the cap is based on the
    // current row rather than the snapshot taken before resolution.
    entry = this.findEntry(editor, logger)
    if (entry === undefined) return
    const capped = capConfig(entry.options.config ?? {}, limit, backup, resolvedWindows, compaction)
    if (loaded.legacy || before !== JSON.stringify(backup.models)) {
      await writeBackup(backupPath, backup)
    }
    if (capped.changed) {
      const beforeWrite = JSON.stringify(backup.models)
      // Use the fresh current config the editor passes under its profile lock,
      // so a concurrent user edit is preserved instead of overwritten by a
      // stale snapshot. Recompute against the same in-memory backup.
      await writeConfigRow(editor, hmr, entry, (current) => (
        capConfig(current, limit, backup, resolvedWindows, compaction).config
      ))
      if (beforeWrite !== JSON.stringify(backup.models)) {
        await writeBackup(backupPath, backup)
      }
      logger.info(`context-capacity: capped model context windows at ${limit} tokens`)
    }
  }

  restore(editor, hmr, logger) {
    return enqueueConfigOp(() => this.restoreNow(editor, hmr, logger))
  }

  async restoreNow(editor, hmr, logger) {
    const backupPath = this.backupPath(editor)
    const { backup } = await readBackup(backupPath)
    if (Object.keys(backup.models).length === 0) {
      // Nothing to restore; drop a leftover backup that holds no models.
      await removeBackup(backupPath)
      return
    }
    // Re-read the entry after the await so restore works against the current row.
    const entry = this.findEntry(editor, logger, 'the recorded originals were not restored')
    if (entry === undefined) return
    const restored = restoreConfig(entry.options.config ?? {}, backup)
    let unrestored = restored.unrestored
    if (restored.changed) {
      await writeConfigRow(editor, hmr, entry, (current) => {
        const applied = restoreConfig(current, backup)
        unrestored = applied.unrestored
        return applied.config
      })
    }
    // An entry this restore could not reach keeps the backup alive so a later
    // disable or a manual recovery still has the originals.
    if (unrestored.length > 0) {
      const names = unrestored.map((key) => key.replace('\u0000', '/')).join(', ')
      logger.warn(`context-capacity: could not restore the recorded originals for ${names}; the backup file was kept at ${backupPath}`)
      return
    }
    // Only drop the backup once the originals are back on disk, so a failed
    // restore can be retried on the next disable or uninstall.
    await removeBackup(backupPath)
    logger.info('context-capacity: restored original model capacities and removed the backup')
  }
}
