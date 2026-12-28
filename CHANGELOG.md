# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [5.4.0] - 2026-12-28

### Added

- `FetchRulesError.statusCode` is now set on the error that `refreshRules()` throws and `getLoadError()` returns: the HTTP status the last attempt failed with, from the API or the CDN. It stays `undefined` when there was no such status, as with a network error or a timeout. Before, it was always `undefined` there. (ZEN-1761)

### Changed

- **A failed `refreshRules()` keeps the rules the SDK already has**, for the manager and all its copies. It still throws the error, and `getLoadError()` still returns it. Before, it dropped the rules, so every flag fell back to its default. If your code relied on a failed refresh to switch flags to their defaults, catch the error and handle that yourself. The SDK tries again 30 seconds after the failed refresh (or after `cacheTtl`, if that is shorter), and that attempt asks the API instead of taking the old rules from the cache. (ZEN-1761)
- Each request for the rules now times out after 10 seconds, and each usage report after 5. The limit includes reading the body. Before, there was no limit, so an API that accepted the request and never answered left `single()`, `all()` and `refreshRules()` waiting. A rules load that times out is tried 3 times, like other network errors, so it can take about 30 seconds to fail. (ZEN-1761)
- A 401, 403 or 404, from the API or the CDN, now fails a rules load at once instead of after 3 attempts. Other failures still get 3 attempts. The error's message no longer says "after 3 attempts" when there was only one. (ZEN-1761)
- A manager and its copies now run one rules load at a time. A `refreshRules()` called during another load starts when that load ends, and refreshes called in the meantime share it, so each caller gets rules that were requested after their call. An evaluation that needs to load the rules while a refresh is running waits for that refresh instead of starting a load beside it. During the wait after a failed load, evaluations still answer at once. (ZEN-1761)
- A custom cache now gets 5 seconds for each read and each write. After that the SDK goes on without it, as it already did when the cache threw an error. Before, a cache that never answered left evaluations waiting. (ZEN-1761)
- A failed rules load now logs one warning, which says why it failed and whether the SDK serves the rules it has or your defaults. Before, every evaluation that waited for the load logged its own, next to a "Failed to load rules from API" entry at error level. That entry is gone, so if you alert on it, use the warning that starts with "Failed to load rules" instead. The warnings about single attempts stay. (ZEN-1761)

### Fixed

- `all()` now serves your defaults when the rules can't be loaded, as `single()` does. It returns a flag for each entry of the `DefaultsCollection` you gave `withDefaults()`, with the type and value `single()` serves for that key, or an empty list if you gave none. Before, `all()` returned an empty list even with a collection. Nothing changes while the SDK has rules, from this load or an earlier one: `all()` lists only the flags they hold, and rules with no flags still give an empty list. If your code took an empty list to mean that the load failed, read `getLoadError()` instead. (ZEN-2547)
- A `refreshRules()` called while the first load is running is no longer ignored when that load then fails. Before, the SDK dropped the rules it had just fetched and served defaults until the next attempt, up to 30 seconds later. (ZEN-2547)

## [5.3.2] - 2026-12-27

### Changed

- Updated the development dependencies `@typescript-eslint/eslint-plugin` (8.75.0 to 8.76.0) and `prettier` (3.10.2 to 3.10.3). These updates don't change the code or what you install.

## [5.3.1] - 2026-12-20

### Fixed

- A flag whose value the SDK can't read is now treated as missing. A string flag whose value is `{ "duration": "PT5S" }` made `single()` serve `""`, and `all()` list it, instead of your default. Now `single()` serves your default and `all()` leaves the flag out. That also covers a value of another type, a value of the wrong shape, and a json flag whose value is a bare scalar. The value is checked after the rollout and the rules have chosen it, so this holds for the flag's own value, for the value of a rule that matches and for the rollout's value. Only a context that is served such a value is affected: it is not served the rule after it or the flag's own value, and every other context is served as before. A flag with an unreadable own value still serves a readable value from a matching rule or rollout. The flag's key is logged at debug level. (ZEN-2725)

### Changed

- Updated the development dependencies `eslint` (10.16.0 to 10.17.0), `eslint-config-prettier` (10.1.9 to 10.2.0), `@typescript-eslint/eslint-plugin` (8.74.0 to 8.75.0), `@typescript-eslint/parser` (8.74.0 to 8.76.0) and `@types/node` (26.6.11 to 26.6.12). These updates don't change the code or what you install.

## [5.3.0] - 2026-12-15

### Added

- The SDK can evaluate rules files that list identifiers as hashes. The API is starting to hash the identifiers of context and segment rules, so that the rules file no longer lists who you target in plain text. This is not encryption: someone who already knows or can guess an identifier can still check whether it is listed. When a file says its identifiers are hashed, the SDK hashes your context's identifier the same way (SHA-256 of the file's salt and the identifier) before comparing. Your code doesn't change, and percentage rollouts still use the identifier as you set it. A file that hashes identifiers in a way this version doesn't know matches no context or segment rule, and the SDK logs a warning.
- The `IdentifierHash` type, and `identifier_hash` on `RulesResponse`.

### Changed

- Rules are now cached under the key `zenmanage_rules_v2` (before, `zenmanage_rules`), so that an older version of the SDK never reads hashed rules after a downgrade. The first load after you upgrade fetches the rules from the API. If your own code reads, writes or deletes the cached rules by name, use the new key.

## [5.2.2] - 2026-12-14

### Fixed

- A flag with no value in the rules file (`target: []`, which the API sends for a flag with no published value, or no `target` at all) is now treated as missing: `single()` serves your default and `all()` leaves it out. Before, reading it threw `TypeError: Cannot read properties of undefined`, even when you gave a default. A flag whose only published value is rolling out still serves that value to contexts inside the rollout.
- A rollout percentage outside 0 to 100 no longer throws `Percentage must be between 0 and 100`. Below 0 means nobody is in the rollout, and above 100 means everyone with an identifier. Before, one such flag made `single()` reject even with a default, and made `all()` reject for every flag. `isInBucket()` follows the same rule.

## [5.2.1] - 2026-12-11

### Changed

- Updated the development dependency `prettier` (3.10.1 to 3.10.2), and the `actions/setup-node` (7.1.0 to 7.2.0) and `JS-DevTools/npm-publish` (4.1.5 to 4.1.6) actions that CI and publishing use. These updates don't change the code or what you install.

## [5.2.0] - 2026-12-10

### Added

- `FlagManager.getLoadError()` returns why the last rules load failed, or `null` if it didn't. `all()` and `single()` still don't throw when the rules can't be loaded (`single()` returns the default you gave it), so before this a failed load looked the same as an environment with no flags. The error stays until a load succeeds, so you can read it after any call, and a manager made with `withContext()` or `withDefaults()` reports the same error as the one it came from. It also reports a reload that failed while the previous rules are still being served.

### Fixed

- A cache that can't be read no longer stops the rules from loading. Before, when the cache's `get()` rejected (for example because `AsyncStorage.getItem` failed in a React Native app), the SDK made no rules request, so `single()` served your default even though the API was reachable, and kept doing so for as long as the cache kept failing. A cache that can't be read now counts as an empty one: the SDK logs a warning and loads the rules from the API. A cache that can't be written to already didn't fail the load.

## [5.1.0] - 2026-12-06

### Changed

- A manager made with `withContext()` or `withDefaults()` now shares the rules with the manager it came from: the parsed flags, when they expire, and any reload in progress. Before, each copy read the cache and parsed the whole rules payload itself the first time it was used, so code that makes a copy per request (a server helper, for example) parsed the rules on every request. Now they are parsed once per cache lifetime, however many copies there are. Each copy keeps its own context and defaults.
- Copies that find the rules missing or expired at the same time now make one cache read and one API request between them, and when that request fails they share its result and the 30 second pause before the next attempt. A copy also keeps the rules its source had when a reload fails, instead of starting empty.
- `refreshRules()` on a copy now refreshes the rules for the manager it came from and for its other copies, and the other way round. A refresh that fails drops the rules for all of them. Before, a refresh only reached the manager it was called on.
- Rules from a load that started before a `refreshRules()` no longer replace the refreshed rules when that load finishes later, in memory or in the cache. Before, a slow reload could do this.

## [5.0.1] - 2026-12-04

### Changed

- Updated the development dependencies `vitest` and `@vitest/coverage-v8` (5.1.1 to 5.1.2), `eslint` (10.15.0 to 10.16.0), `eslint-config-prettier` (10.1.8 to 10.1.9) and `@types/node` (26.6.6 to 26.6.11), and the transitive `cross-spawn` (7.0.6 to 7.1.2) and `minimatch` (11.0.9 to 11.0.10). This clears one critical and two high `cross-spawn` advisories and one low `minimatch` advisory in the development tree. These updates don't change the code or what you install.

## [5.0.0] - 2026-12-04

### Changed

- **Breaking:** The SDK now requires Node.js 22 or later. `engines.node` was `>=16.0.0` and is now `>=22.0.0`, and CI tests Node.js 22 and 24. Browser support doesn't change, and neither does the API.

  **Check this before upgrading** if you run the SDK on Node.js 20 or older. Installs that enforce `engines` (Yarn 1, or npm and pnpm with `engine-strict`) fail there, and others print a warning. Move to Node.js 22 or later, or stay on 4.x.

  5.0.0 includes the fixes in 4.0.1.

## [4.0.1] - 2026-12-04

### Fixed

- A `context` rule using `notequal` or `notin` now matches a context when none of the rule's targets is of that context's type. With a rule listing the user `alice`, an organization (even one also identified as `alice`) now matches `notin`, because it isn't one of the listed contexts. Before, no `context` rule matched it. A context without an identifier, and a rule without any targets, still match nothing.

  **Check this before upgrading** if you use negated `context` rules and evaluate more than one context type: some contexts will now match a rule they used to skip, and get its value.

- A `context` or `segment` rule with a `null` entry in its list of values no longer throws during evaluation. The entry can't be read, so a `segment` rule with one matches nothing, and a `context` rule uses its other entries.

## [4.0.0] - 2026-12-02

### Changed

- **Breaking:** `asBool()`, `asString()` and `asNumber()` now follow the same cross-type table as the other Zenmanage SDKs. Each accessor only reads its own flag type, and returns a safe value for every other type:

  | Flag value | Call         | Before   | Now    |
  | ---------- | ------------ | -------- | ------ |
  | `0`        | `asBool()`   | `false`  | `true` |
  | `""`       | `asBool()`   | `false`  | `true` |
  | `true`     | `asString()` | `"true"` | `""`   |
  | `42`       | `asString()` | `"42"`   | `""`   |
  | `true`     | `asNumber()` | `1`      | `0`    |
  | `"42"`     | `asNumber()` | `42`     | `0`    |

  `asBool()` is `true` for every string, number and json flag, whatever its value. `asNumber()` no longer parses strings, so `"12px"` is `0` instead of `12`. `isEnabled()` and `asJson()` are unchanged.

  **Check this before upgrading.** A number flag holding `0` that you read with `asBool()` switches from off to on. A string flag that you read with `asNumber()`, or a number or boolean flag that you read with `asString()`, returns the zero value. To read a boolean flag, use `isEnabled()`. Read each flag with the accessor that matches its type.

- Updated the development dependencies `typescript-eslint` (8.72.2 to 8.74.0) and `prettier` (3.9.9 to 3.10.1), which clears a `minimatch` advisory in the development tree. These updates don't change the code or what you install.

## [3.5.6] - 2026-11-29

### Fixed

- `segment` rules now count every member of the segment. `equal` matched only the first member, and `notequal` matched every other member of the segment. `notequal` and `notin` now also match when the segment is empty or has no member of the context's type. A rule whose member list is missing or can't be read matches nothing. `context` rules are unchanged.

## [3.5.5] - 2026-11-29

### Changed

- Build and type-check with TypeScript 7. No changes to the published package: the built output is byte-for-byte the same.

### Fixed

- Percentage rollouts now bucket identifiers with non-ASCII characters the same way the Zenmanage API and the other SDKs do. `crc32b` kept only the low byte of each character; it now hashes the UTF-8 bytes, in browsers, Node.js and React Native.

  **Check this before upgrading if your context identifiers can contain non-ASCII characters** (accented letters, non-Latin scripts, emoji). Many of those users get a different bucket, so some move into a rollout that is already running and others move out of it. Identifiers made only of ASCII characters keep the same bucket. While apps are on mixed versions, an affected user can get a different result from each one. The exported `crc32b` function also returns different values for non-ASCII input.

## [3.5.4] - 2026-11-21

### Changed

- Updated the development dependencies `vitest`, `@vitest/coverage-v8`, `eslint` and `@typescript-eslint/eslint-plugin`. No changes to the published package.

## [3.5.1] - 2026-10-10

### Changed

- `ConfigBuilder` no longer reads `process.versions` when it works out the runtime. The check never changed the result (every runtime without a `window` or `document` was already treated as `node`), but it made `next build` warn that "A Node.js API is used (process.versions) which is not supported in the Edge Runtime" for any app importing `@zenmanage/sdk` from middleware. The warning is gone; behaviour is the same.

### Fixed

- A `FlagManager` now reloads its rules once `cacheTtl` has passed. Before, it kept the first rules it loaded until the process restarted (unless you called `refreshRules()`), so `withCacheTtl()` had no effect on a long-running server that kept using `zenmanage.flags()`. Clones made with `withContext()` and `withDefaults()` expire on the same schedule as the manager they came from. Within the TTL nothing changes: evaluations still read neither the cache nor the API. When the TTL has passed, the rules are re-read from the cache first, then the API, and callers that arrive together share one reload.
- A failed reload no longer throws away the rules the manager already has. If the API can't be reached when the TTL runs out, the manager keeps serving its existing rules and tries again after 30 seconds (or after `cacheTtl`, if that is shorter). A manager whose very first load failed used to stay empty until restart; it now tries again on the same schedule. `refreshRules()` is unchanged: a failed explicit refresh still clears the rules and throws.
- A cache that can't be written to no longer fails a load that succeeded. Once the rules have been fetched from the API they are used even if the cache write throws; the SDK logs a warning and fetches again at the next reload. Before, the write error was thrown after the rules were fetched, and `refreshRules()` cleared them.

## [3.5.0] - 2026-10-04

### Added

- `ConfigBuilder.withClientAgent(name)` and `ConfigBuilder.withSdkVersion(version)` let a package that wraps this SDK (such as `@zenmanage/react`) report itself in the `X-ZEN-CLIENT-AGENT` header instead of the default `zenmanage-javascript` / `zenmanage-javascript-node`. An overridden agent is sent exactly as given, with no `-node` suffix for server keys. `build()` throws a `ConfigurationError` if either value is empty or contains characters that aren't valid in the header (letters, digits, `.`, `_` and `-` only, plus `+` in versions).

### Changed

- Upgraded the dev tooling to `vitest` and `@vitest/coverage-v8` 5. This only affects contributors and CI — the published package is unchanged. Vitest 5 does not run on Node 18, so the CI matrix is now Node 20, 22 and 24. The package's `engines` field is unchanged.

### Fixed

- `single()` and `all()` now fall back to the caller-supplied default (inline parameter or `DefaultsCollection` entry) instead of throwing when rule-loading fails outright — e.g. an unreachable API or an invalid/misconfigured environment token. Previously an evaluation error on the network call was thrown all the way through `single()`/`all()` even when a usable default was available, so a client that couldn't resolve its environment couldn't serve defaults either.
- Usage reporting now defaults to on when `enableUsageReporting` isn't set, as `Config` has always documented (`default: true`). `ConfigBuilder` always sets it, so builder users were never affected. A `Config` object written by hand without that field silently had usage reporting off, because the internal API client defaulted to `false`. If you depend on that, set `enableUsageReporting: false`.
- `new Zenmanage(config)` now applies the defaults `Config` documents for a `Config` written by hand, instead of throwing or crashing. Omitting `cacheBackend` threw `Invalid cache backend: undefined`; it now defaults to `'memory'`. Omitting `logger` crashed with `Cannot read properties of undefined` the first time the SDK logged, for example when rules failed to load; it now defaults to a silent logger. `ConfigBuilder` already set both, so builder users were never affected.

## [3.4.0] - 2026-09-24

### Added

- Support for the `json` flag type: `Flag.asJson()` returns the decoded value (an object or array). Object/array default values passed to `single()` or `DefaultsCollection` are now typed as `json` instead of being coerced through the `string` fallback, so `asJson()` on a missing flag with such a default returns it unchanged.

### Changed

- `FlagManager.single()` now looks up flags by key in a `Map` built when rules are parsed, instead of scanning the flags array on every call — this is the hot path, hit once per flag check per request.

## [3.3.2] - 2026-09-23

### Fixed

- Flags with a `type` this SDK release doesn't recognize (e.g. a future `json` flag type) are now skipped when parsing a rules payload, instead of being evaluated with a silently mis-parsed value. Looking up such a flag by key now behaves exactly like a missing flag: it resolves to the caller-supplied default (or throws the standard "Flag not found" error if none was given), and every other flag in the payload is unaffected. Previously, `asString()`/`asNumber()`/`getValue()` on an unrecognized-type flag could return a garbage value (e.g. `"[object Object]"`) instead of the caller's default, and `single()` with no default would resolve the flag instead of throwing "not found". A warning is now logged once per unrecognized flag encountered while loading rules.

## [3.3.1] - 2026-08-28

### Fixed

- The `X-ZEN-CLIENT-AGENT` header now reports `zenmanage-javascript-node/<version>` when the SDK is used with a server key (`srv_...`), instead of the same `zenmanage-javascript/<version>` sent for browser client-key usage. The API's per-SDK-family key-type check couldn't otherwise distinguish a Node.js server-side caller from a browser one, since both run this same package, and was rejecting valid server-key usage with a 401.

## [3.3.0] - 2026-08-16

### Added

- CI now automatically publishes the package to npm on every merge to `main`, skipping the publish when the `package.json` version hasn't changed.

## [3.2.1] - 2026-08-05

### Fixed

- `FlagManager.single()` now sends the caller-supplied default value on usage reports even when the flag is found, not only when it falls back to a default. Previously the `X-ZEN-DEFAULT-VALUE` header was only sent for flags that didn't resolve at all.
- The `X-ZEN-CLIENT-AGENT` header now reports the SDK's actual `package.json` version instead of a hardcoded constant that had drifted out of date (stuck at `3.0.0` since the 3.1.x/3.2.0 releases).

### Changed

- Renamed request headers to use a consistent `X-ZEN-` prefix: `X-API-Key` → `X-ZEN-API-KEY`, `X-ZENMANAGE-CONTEXT` → `X-ZEN-CONTEXT`, and `X-DEFAULT-VALUE` → `X-ZEN-DEFAULT-VALUE`.

## [3.2.0] - 2026-07-30

### Changed

- Usage reports now include the default value the SDK fell back to (inline default or `DefaultsCollection` entry), sent via the `X-DEFAULT-VALUE` header, so it can be persisted and shown on the flag detail page.
- **Browser-safe default entry point**: `@zenmanage/sdk` no longer imports Node.js built-ins (`fs`, `path`, `util`), making it fully compatible with browser bundlers (Webpack, Vite, Rollup, esbuild, etc.) and CDNs.
- **New Node.js entry point**: `@zenmanage/sdk/node` re-exports everything from the main entry plus `FileSystemCache`. Use this when you need filesystem caching on a Node.js server.
- **New `.withCache()` config method**: `ConfigBuilder.withCache(cache)` accepts any `Cache` implementation, making it easy to provide `FileSystemCache` (from the node entry) or a completely custom cache (e.g., Redis, IndexedDB).
- `ConfigBuilder.fromEnvironment()` now gracefully returns an empty builder in browser environments where `process` is not available.
- Selecting `cacheBackend: 'filesystem'` without a custom cache instance now throws a clear error directing users to `@zenmanage/sdk/node`.

## [1.0.0] - 2024-02-09

### Added

- Initial release of the Zenmanage JavaScript SDK
- Full TypeScript support with type definitions
- Support for both Node.js (16+) and modern browsers
- Multiple cache backends: In-Memory, Filesystem (Node.js only), and Null
- Context-based flag evaluation with user attributes
- Rule engine for server-side flag targeting
- Default values support (inline defaults and DefaultsCollection)
- Comprehensive error handling with custom error types
- Fluent ConfigBuilder API
- Usage reporting (optional)
- Automatic retry logic for API requests
- Full test suite with high coverage
- Complete documentation with examples
- ESM and CommonJS support (dual package)

### Features

- Boolean, string, and number flag types
- Type-safe flag value accessors
- Context attributes for fine-grained targeting
- Configurable cache TTL
- Environment variable configuration support
- Custom logger interface
- Flag refresh functionality
- A/B testing capabilities

### Cache Backends

- **InMemoryCache**: Fast, works everywhere, default choice
- **FileSystemCache**: Persistent cache for Node.js servers
- **NullCache**: No caching for testing and debugging

### Supported Operators

- equals, not_equals
- contains, not_contains
- in, not_in
- starts_with, ends_with
- gt, gte, lt, lte (numeric comparisons)

### Documentation

- Comprehensive README with usage examples
- API reference documentation
- 5 detailed example files
- TypeScript type definitions
- Best practices guide

### Testing

- Unit tests for all core functionality
- Test coverage for cache implementations
- Context and attribute testing
- Rule engine evaluation tests
- Configuration builder tests
- Flag type conversion tests
