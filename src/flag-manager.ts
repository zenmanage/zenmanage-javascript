import type {
  Logger,
  FlagValue,
  FlagType,
  FlagData,
  FlagTarget,
  Rule,
  RulesResponse,
} from './types';
import type { Cache } from './cache';
import { Flag } from './flag';
import { Context } from './context';
import { ApiClient } from './api-client';
import { RuleEngine } from './rule-engine';
import { DefaultsCollection } from './defaults-collection';
import { EvaluationError } from './errors';
import { isInBucket } from './rollout';
import { withTimeout } from './timeout';
import {
  identifierMatcher,
  rawIdentifiers,
  unmatchableIdentifiers,
  type IdentifierMatcher,
} from './identifier-hash';

/**
 * Versions that can't match hashed identifiers store their rules under `zenmanage_rules`, so
 * one of them never reads hashed rules after a downgrade.
 */
const CACHE_KEY = 'zenmanage_rules_v2';

/**
 * How long to wait before trying again after rules fail to (re)load. Reading
 * the rules retries the API with backoff, so without this pause a down API
 * would make every flag evaluation pay for a full retry cycle. Capped by
 * `cacheTtl` for managers configured with a shorter TTL.
 */
const RELOAD_RETRY_SECONDS = 30;

/**
 * How long a read or a write of the cache may take. There is one load at a time, so without a
 * limit a custom cache that never answers would hold up every later load too.
 */
const CACHE_TIMEOUT_SECONDS = 5;

/**
 * Flag types this SDK release knows how to evaluate. The API may serve
 * additional types that a given SDK release predates — see
 * `isKnownFlagType`.
 */
const KNOWN_FLAG_TYPES: ReadonlySet<FlagType> = new Set(['boolean', 'string', 'number', 'json']);

/**
 * Narrows a flag's wire `type` to one this SDK release knows how to
 * evaluate. The API is expected to add new flag types over time; an SDK
 * release older than a given type must not throw or mis-parse when it
 * encounters one, so unrecognized types are filtered out at load time
 * rather than assumed to be one of the known variants.
 */
function isKnownFlagType(type: unknown): type is FlagType {
  return KNOWN_FLAG_TYPES.has(type as FlagType);
}

/**
 * Whether a target holds a value to serve. The API sends `target: []` for a
 * flag with no published value, and a damaged file may have no target at all.
 * The parameter is looser than `FlagTarget` because it describes what can be in
 * the file, not what should be.
 */
function hasValue(target: { value?: { value?: unknown } } | undefined): boolean {
  const value: unknown = target?.value?.value;
  return typeof value === 'object' && value !== null && Object.keys(value).length > 0;
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  // A custom cache can reject with anything, including a value that has no
  // string form (`Object.create(null)`). Recording the failure must not throw.
  try {
    return new Error(String(error));
  } catch {
    return new Error('Failed to load rules');
  }
}

/**
 * The rules in memory, and everything that goes with them. One instance is
 * shared by a manager and every copy made from it (`withContext()`,
 * `withDefaults()`), so the rules are parsed once per cache lifetime however
 * many copies evaluate against them.
 */
class RulesState {
  /**
   * Null while there are no rules to answer from, because no load has worked yet. Rules that
   * hold no flags are an empty list.
   */
  flags: Flag[] | null = null;
  flagsByKey: Map<string, Flag> | null = null;
  /** How the file these flags came from lists identifiers. Always replaced with the flags. */
  identifierMatcher: IdentifierMatcher = rawIdentifiers;
  /**
   * Epoch ms after which the rules are read again, from the cache, then the API. Also set after
   * a failed load, with or without rules in memory, to wait before the next attempt.
   */
  expireAt = Number.NEGATIVE_INFINITY;
  /** The load in progress, whoever started it. There is never more than one. */
  loading: Promise<void> | null = null;
  /**
   * The refresh that starts when `loading` ends, shared by every `refreshRules()` called before
   * it does. See `refreshRules()`.
   */
  nextRefresh: Promise<void> | null = null;
  /**
   * Set from the start of a refresh until rules are loaded. The cache still holds the rules the
   * refresh was to replace, so after one that failed the next load goes straight to the API.
   */
  refreshDue = false;
  /** Why the last load failed, until a load succeeds. See `getLoadError()`. */
  loadError: Error | null = null;
}

/**
 * Main flag manager that orchestrates fetching, caching, and evaluating flags
 */
export class FlagManager {
  /** Shared with every copy of this manager; see `copy()`. */
  private readonly rules = new RulesState();
  private context: Context;
  private defaults: DefaultsCollection;

  constructor(
    private readonly apiClient: ApiClient,
    private readonly cache: Cache,
    private readonly ruleEngine: RuleEngine,
    private readonly cacheTtl: number,
    private readonly logger: Logger
  ) {
    this.context = new Context('anonymous');
    this.defaults = new DefaultsCollection();
  }

  /**
   * Get all flags evaluated against the current context.
   *
   * Never throws because the rules can't be loaded. With no rules to answer from, it returns a
   * flag for each entry of this manager's `DefaultsCollection`, or an empty list if it has none.
   * With rules, it returns only the flags they hold: a default is never added for a flag they
   * lack, and rules that hold no flags give an empty list.
   */
  async all(): Promise<Flag[]> {
    await this.ensureRulesLoaded();

    const { flags } = this.rules;

    if (flags === null) {
      return this.flagsFromDefaults();
    }

    return flags
      .map((flag) => this.evaluateFlag(flag))
      .filter((flag): flag is Flag => flag !== null);
  }

  /**
   * Get a single flag by key
   */
  async single(key: string, defaultValue?: FlagValue): Promise<Flag> {
    await this.ensureRulesLoaded();

    const flag = this.rules.flagsByKey?.get(key);
    // Null for a flag with no value to serve this context, which is a missing flag
    const evaluated = flag ? this.evaluateFlag(flag) : null;

    if (evaluated) {
      // Report usage for this flag, including the effective default (inline
      // parameter, falling back to a DefaultsCollection entry) so it's recorded
      // even when the flag was found and evaluated normally
      await this.reportUsage(
        key,
        this.getUsageContext(),
        this.resolveEffectiveDefault(key, defaultValue)
      );

      return evaluated;
    }

    // Priority 1: Use inline default parameter if provided
    if (defaultValue !== undefined) {
      const flagFromDefault = this.createFlagFromDefault(key, defaultValue);
      // Report usage even for default values
      await this.reportUsage(key, this.getUsageContext(), defaultValue);

      return flagFromDefault;
    }

    // Priority 2: Check DefaultsCollection
    if (this.defaults.has(key)) {
      const defaultVal = this.defaults.get(key);
      if (defaultVal !== undefined) {
        const flagFromDefault = this.createFlagFromDefault(key, defaultVal);
        // Report usage even for default values
        await this.reportUsage(key, this.getUsageContext(), defaultVal);

        return flagFromDefault;
      }
    }

    throw new EvaluationError(`Flag not found: ${key}`);
  }

  /**
   * Create a new FlagManager instance with a different context
   */
  withContext(context: Context): FlagManager {
    const clone = this.copy();
    clone.context = context;
    return clone;
  }

  /**
   * Create a new FlagManager instance with default values
   */
  withDefaults(defaults: DefaultsCollection): FlagManager {
    const clone = this.copy();
    clone.defaults = defaults;
    return clone;
  }

  /**
   * Copy this manager. The copy has its own context and defaults but shares
   * the rules state with its source: the parsed rules, when they expire and
   * any load in progress. So a server that makes a copy per request parses
   * the rules once per cache lifetime instead of once per request, copies
   * that find the rules expired together make one cache and API read between
   * them, and a copy follows the same TTL as its source instead of holding a
   * snapshot forever. A failed load leaves every copy with the rules the
   * source had.
   */
  private copy(): FlagManager {
    const clone = Object.create(Object.getPrototypeOf(this));
    Object.assign(clone, this);
    return clone;
  }

  /**
   * Why the last attempt to load the rules failed, or `null` if it didn't
   * (or hasn't run yet). `all()` and `single()` never throw because the
   * rules couldn't be loaded: `all()` returns the manager's
   * `DefaultsCollection` as flags (none if it has no collection), and
   * `single()` returns the caller's default (or throws "Flag not found" if
   * it was given none). So this is how a caller tells a failed load from a
   * load that worked. The error stays until a load succeeds, so a read
   * before the next attempt (there is a pause after a failure, see
   * `RELOAD_RETRY_SECONDS`) returns the same error object, and callers can
   * use that to report each failure once. Shared with every copy of this
   * manager, like the rules.
   *
   * It also reports a reload or a `refreshRules()` that failed while the
   * previous rules are still being served: the rules in use are then stale,
   * not missing.
   */
  getLoadError(): Error | null {
    return this.rules.loadError;
  }

  /**
   * Report flag usage to the API
   */
  async reportUsage(key: string, context?: Context, defaultValue?: FlagValue): Promise<void> {
    await this.apiClient.reportUsage(key, context, defaultValue);
  }

  /**
   * Resolve the default value that would be used if this flag fell back,
   * prioritizing the inline parameter over a DefaultsCollection entry.
   */
  private resolveEffectiveDefault(key: string, defaultValue?: FlagValue): FlagValue | undefined {
    if (defaultValue !== undefined) {
      return defaultValue;
    }

    return this.defaults.has(key) ? this.defaults.get(key) : undefined;
  }

  private getUsageContext(): Context | undefined {
    if (
      this.context.getType() === 'anonymous' &&
      this.context.getName() === undefined &&
      this.context.getIdentifier() === undefined &&
      this.context.getAttributes().length === 0
    ) {
      return undefined;
    }

    return this.context;
  }

  /**
   * Force refresh rules from the API, without waiting for `cacheTtl` or for the pause after a
   * failed load. The rules are shared with every copy of this manager (and with the manager it
   * was copied from), so a refresh on any of them is seen by all of them.
   *
   * There is only ever one load at a time. A refresh called during another load starts when that
   * one ends, and refreshes called while it waits share it. So however many are called together,
   * each brings rules that were requested after it was called.
   *
   * A refresh that fails keeps the rules the SDK already has, and the SDK tries again by itself
   * 30 seconds later (or after `cacheTtl`, if that is shorter).
   *
   * @throws FetchRulesError if the rules can't be fetched. `getLoadError()` returns it too.
   */
  async refreshRules(): Promise<void> {
    this.logger.info('Refreshing rules from API');
    const { rules } = this;

    if (rules.nextRefresh === null) {
      if (rules.loading === null) {
        return this.startRefresh();
      }

      rules.nextRefresh = this.startRefreshAfter(rules.loading);
    }

    return rules.nextRefresh;
  }

  private async startRefreshAfter(loading: Promise<void>): Promise<void> {
    try {
      await loading;
    } catch {
      // Its own callers know, and the refresh runs either way
    }

    this.rules.nextRefresh = null;
    await this.startRefresh();
  }

  private startRefresh(): Promise<void> {
    this.rules.refreshDue = true;
    return this.startLoad(() => this.loadRulesFromApi());
  }

  /**
   * Ensure rules are loaded and still within `cacheTtl`. Rules already in
   * memory are used as-is until they expire, with no cache or API read per
   * evaluation; after that they are re-read from the cache, then the API.
   * During the wait after a failed load there may be no rules in memory, and
   * that is left as it is too. Callers that arrive while a load is running
   * share it, whoever started it.
   *
   * Never throws. A load that fails, because of an unreachable API or a
   * misconfigured environment token, say, has logged why, and `all()` and
   * `single()` go on with the rules in memory or the caller's defaults.
   * `refreshRules()` does throw, since an explicit refresh should surface its
   * own failure to the caller.
   */
  private async ensureRulesLoaded(): Promise<void> {
    const { rules } = this;

    if (Date.now() <= rules.expireAt) {
      return;
    }

    try {
      // `nextRefresh` alone is a refresh about to start, now that the load before it has ended
      await (rules.loading ?? rules.nextRefresh ?? this.startLoad(() => this.reloadRules()));
    } catch {
      // `loadFailed()` has logged it, once for everyone who waited
    }
  }

  /**
   * Run a load as the only one. Callers check that no other is running first.
   */
  private startLoad(load: () => Promise<void>): Promise<void> {
    const { rules } = this;

    rules.loading = load()
      .catch((error) => {
        this.loadFailed(error);
        throw error;
      })
      .finally(() => {
        rules.loading = null;
      });

    return rules.loading;
  }

  /**
   * After a failed load, keep any rules already in memory (a blip in the API shouldn't turn
   * every flag into its default) and wait a short while before trying again, rather than doing
   * so on the very next evaluation.
   */
  private loadFailed(error: unknown): void {
    const { rules } = this;
    const loadError = toError(error);

    rules.loadError = loadError;
    rules.expireAt = Date.now() + Math.min(RELOAD_RETRY_SECONDS, this.cacheTtl) * 1000;

    const served =
      rules.flags === null
        ? 'falling back to configured defaults'
        : 'keeping the rules already in memory';
    this.logger.warn(`Failed to load rules, ${served}`, { error: loadError.message });
  }

  /**
   * Load rules from the cache, falling back to the API.
   */
  private async reloadRules(): Promise<void> {
    // After a failed refresh the rules in memory are as good as the cached ones, and only the API
    // can have the ones the caller asked for. With none in memory, cached rules beat no rules.
    const skipCache = this.rules.refreshDue && this.rules.flags !== null;

    if (!skipCache && (await this.loadRulesFromCache())) {
      return;
    }

    await this.loadRulesFromApi();
  }

  /**
   * Load rules from the cache. Returns false if there is nothing usable
   * there, so the caller goes on to the API. A cache that can't be read (a
   * storage error, say, or no answer in time) counts as an empty one: the
   * cache only saves an API request, so it must not stop the rules from
   * loading.
   */
  private async loadRulesFromCache(): Promise<boolean> {
    let cached: string | null;

    try {
      cached = await withTimeout('Cache read', CACHE_TIMEOUT_SECONDS, () =>
        this.cache.get(CACHE_KEY)
      );
    } catch (error) {
      this.logger.warn('Failed to read cached rules, loading them from the API', {
        error: toError(error).message,
      });
      return false;
    }

    if (cached === null) {
      return false;
    }

    this.logger.debug('Loading rules from cache');

    try {
      const data = JSON.parse(cached);

      if (data && Array.isArray(data.flags)) {
        this.useRules(data as RulesResponse);
        this.startTtl();
        return true;
      }
    } catch (error) {
      this.logger.warn('Failed to parse cached rules', {
        error: (error as Error).message,
      });
    }

    return false;
  }

  /**
   * Make this file's rules the ones in memory. Assigns `flags`, `flagsByKey` and
   * `identifierMatcher` together so they can never fall out of sync: a salt is only
   * ever used with the flags it came with.
   */
  private useRules(file: RulesResponse): void {
    const parsed = this.parseFlags(file.flags);
    const matcher = identifierMatcher(file.identifier_hash);

    // Once, not on every reload of the same kind of file
    if (
      matcher === unmatchableIdentifiers &&
      this.rules.identifierMatcher !== unmatchableIdentifiers
    ) {
      this.logger.warn(
        'The rules hash identifiers in a way this SDK version cannot match, so no context or segment rule will match. Update @zenmanage/sdk.'
      );
    }

    this.rules.loadError = null;
    this.rules.refreshDue = false;
    this.rules.flags = parsed.flags;
    this.rules.flagsByKey = parsed.flagsByKey;
    this.rules.identifierMatcher = matcher;
  }

  /**
   * Start the `cacheTtl` for the rules in memory. Called after the cache
   * write when the rules came from the API, so the rules in memory outlast
   * the cache entry holding them: by the time they expire, so has the entry,
   * and the reload reaches the API instead of re-reading its own entry.
   */
  private startTtl(): void {
    this.rules.expireAt = Date.now() + this.cacheTtl * 1000;
  }

  /**
   * Convert raw flag data from a rules payload into `Flag` instances,
   * skipping any flag whose `type` this SDK release doesn't recognize
   * (e.g. a `json` flag served to an older SDK). A skipped flag behaves
   * exactly like a flag that isn't in the payload at all: `all()` omits
   * it, and `single()` falls back to the caller-supplied default (or
   * throws "Flag not found" if none was given) rather than returning a
   * mis-parsed value. This keeps every other flag in the payload
   * unaffected. A flag with no value to serve, in its own target or in a
   * rollout's, is skipped the same way.
   *
   * Also builds the `flagsByKey` index used by `single()`, keeping
   * first-match-wins semantics on duplicate keys to match the previous
   * linear-scan behavior. Returns both rather than assigning `flagsByKey`
   * as a side effect, so the caller assigns `rules.flags`/`rules.flagsByKey`
   * together and the two can never fall out of sync.
   */
  private parseFlags(flagsData: FlagData[]): { flags: Flag[]; flagsByKey: Map<string, Flag> } {
    const flags: Flag[] = [];
    const flagsByKey = new Map<string, Flag>();

    for (const flagData of flagsData) {
      // Optional chaining guards against a malformed payload entry (e.g. `null`)
      // as well as an unrecognized `type` — either way this flag is skipped
      // rather than throwing and taking the rest of the payload down with it.
      if (!isKnownFlagType(flagData?.type)) {
        this.logger.warn('Skipping flag with unrecognized type; caller default will be used', {
          key: flagData?.key,
          type: flagData?.type,
        });
        continue;
      }

      if (!hasValue(flagData.target) && !hasValue(flagData.rollout?.target)) {
        this.logger.warn('Skipping flag with no value; caller default will be used', {
          key: flagData.key,
        });
        continue;
      }

      const flag = Flag.fromObject(flagData);
      flags.push(flag);

      if (!flagsByKey.has(flag.getKey())) {
        flagsByKey.set(flag.getKey(), flag);
      }
    }

    return { flags, flagsByKey };
  }

  /**
   * Load rules from the API and cache them. If the fetch fails, the rules in
   * memory are left as they were.
   */
  private async loadRulesFromApi(): Promise<void> {
    this.logger.info('Fetching rules from API');

    const response = await this.apiClient.getRules();
    this.useRules(response);

    // Cache the response. The rules are already in hand, so a cache that
    // can't be written to is not a failed load: the next reload just goes
    // to the API again.
    try {
      await withTimeout('Cache write', CACHE_TIMEOUT_SECONDS, () =>
        this.cache.set(CACHE_KEY, JSON.stringify(response), this.cacheTtl)
      );
    } catch (error) {
      this.logger.warn('Failed to cache rules', {
        error: (error as Error).message,
      });
    }

    this.startTtl();

    this.logger.info('Rules loaded and cached', {
      count: this.rules.flags?.length,
    });
  }

  /**
   * Evaluate a flag against the current context.
   *
   * When a rollout is active, the SDK determines which target/rules pair to use
   * by bucketing the context identifier against the rollout percentage.
   *
   * Returns null when the value that applies can't be served: a flag whose only
   * published value is in a rollout, for a context outside that rollout, or a value
   * this SDK release can't read (see `Flag.hasReadableValue()`).
   */
  private evaluateFlag(flag: Flag): Flag | null {
    const rollout = flag.getRollout();
    let target: FlagTarget = flag.getTarget();
    let rules: Rule[] = flag.getRules();

    // A rollout with no value of its own is ignored, rules and all
    if (rollout && hasValue(rollout.target)) {
      // Rollout is active — determine which target to use via bucketing
      const contextIdentifier = this.context.getIdentifier() ?? null;
      const inBucket = isInBucket(rollout.salt, contextIdentifier, rollout.percentage);

      if (inBucket) {
        // Context is in the rollout bucket — use rollout target & rules
        target = rollout.target;
        rules = rollout.rules || [];
      }
      // Otherwise keep the fallback target & rules already selected above
    }

    if (!hasValue(target)) {
      return null;
    }

    if (rules.length > 0) {
      // Evaluate rules against context
      const matchedRule = this.ruleEngine.evaluate(
        rules,
        this.context,
        this.rules.identifierMatcher
      );

      if (matchedRule) {
        // Matched rule's value overrides the selected target's value
        target = {
          version: target.version,
          expired_at: target.expired_at,
          published_at: target.published_at,
          scheduled_at: target.scheduled_at,
          value: matchedRule.value,
        };
      }
    }

    const evaluated = new Flag(
      flag.getVersion(),
      flag.getType(),
      flag.getKey(),
      flag.getName(),
      target,
      rules
    );

    // Checked after the rollout and the rules have chosen the value. A context that is
    // served a value this release can't read gets the flag as missing: it is not served
    // the rule after it, or the flag's own value. Every other context is served as before.
    if (!evaluated.hasReadableValue()) {
      this.logger.debug(
        "Flag has a value this SDK release can't read for this context; treating it as missing",
        { key: flag.getKey() }
      );
      return null;
    }

    return evaluated;
  }

  /**
   * The `DefaultsCollection` as flags, each the one `single()` serves for its key. An entry set
   * to `undefined` has no value to serve, so it is left out.
   */
  private flagsFromDefaults(): Flag[] {
    const flags: Flag[] = [];

    for (const key of this.defaults.keys()) {
      const value = this.defaults.get(key);

      if (value !== undefined) {
        flags.push(this.createFlagFromDefault(key, value));
      }
    }

    return flags;
  }

  /**
   * Create a flag from a default value
   */
  private createFlagFromDefault(key: string, defaultValue: FlagValue): Flag {
    let type: FlagType;
    let target: FlagTarget;

    if (typeof defaultValue === 'boolean') {
      type = 'boolean';
      target = { value: { value: { boolean: defaultValue } } };
    } else if (typeof defaultValue === 'number') {
      type = 'number';
      target = { value: { value: { number: defaultValue } } };
    } else if (typeof defaultValue === 'object' && defaultValue !== null) {
      type = 'json';
      // Shallow-clone so a caller mutating the object/array they passed in
      // afterward can't reach back into this flag's stored value.
      target = {
        value: {
          value: { json: Array.isArray(defaultValue) ? [...defaultValue] : { ...defaultValue } },
        },
      };
    } else {
      type = 'string';
      target = { value: { value: { string: String(defaultValue) } } };
    }

    return new Flag('1', type, key, key, target, []);
  }
}
