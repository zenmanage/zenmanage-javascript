# Zenmanage JavaScript SDK

[![CI](https://github.com/zenmanage/zenmanage-javascript/actions/workflows/ci.yml/badge.svg)](https://github.com/zenmanage/zenmanage-javascript/actions/workflows/ci.yml) [![Version](https://img.shields.io/npm/v/@zenmanage/sdk)](https://www.npmjs.com/package/@zenmanage/sdk) [![License](https://img.shields.io/github/license/zenmanage/zenmanage-javascript)](LICENSE) [![Codacy Badge](https://app.codacy.com/project/badge/Grade/4d7fdf1bbcfe42e897358f2aa7032880)](https://app.codacy.com/gh/zenmanage/zenmanage-javascript/dashboard?utm_source=gh&utm_medium=referral&utm_content=&utm_campaign=Badge_grade) [![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg)](https://www.typescriptlang.org/)

Add feature flags to your JavaScript/TypeScript application in minutes. Control feature rollouts, A/B test, and manage configurations without deploying code. Works in both Node.js and browsers!

## Entry Points

The SDK ships two entry points:

| Import                | Environment           | Includes                               |
| --------------------- | --------------------- | -------------------------------------- |
| `@zenmanage/sdk`      | **Browser + Node.js** | Core SDK, `InMemoryCache`, `NullCache` |
| `@zenmanage/sdk/node` | **Node.js only**      | Everything above + `FileSystemCache`   |

Use `@zenmanage/sdk` for browser apps or universal code. Use `@zenmanage/sdk/node` when you need filesystem caching in a Node.js server.

## Why Zenmanage?

- 🚀 **Fast**: Rules cached locally - ~1ms evaluation time
- 🎯 **Targeted**: Roll out features to specific users, organizations, or segments
- 🛡️ **Safe**: Graceful fallbacks and error handling built-in
- 📊 **Insightful**: Automatic usage tracking (optional)
- 🧪 **Testable**: Easy to mock in tests
- 🌐 **Universal**: Works in Node.js (22+) and modern browsers
- 📘 **TypeScript**: Full type definitions included

## Installation

```bash
npm install @zenmanage/sdk
```

**Browser Requirements**: Modern browsers with fetch API support (or use a polyfill)
**Node.js Requirements**: Node.js 22 or later

## Key Compatibility

- Browser/client runtime: client keys prefixed with `cli_`
- Node.js/server runtime: server keys prefixed with `srv_`
- Mobile keys (`mob_`) are rejected by this SDK at initialization

## Get Started in 60 Seconds

### 1. Get your environment token from [zenmanage.com](https://zenmanage.com)

### 2. Initialize the SDK:

```typescript
import { Zenmanage, ConfigBuilder } from '@zenmanage/sdk';

const zenmanage = new Zenmanage(
  ConfigBuilder.create().withEnvironmentToken('cli_your_client_key_here').build()
);
```

### 3. Check a feature flag:

```typescript
const flag = await zenmanage.flags().single('new-dashboard');

if (flag.isEnabled()) {
  // Show new dashboard
  showNewDashboard();
} else {
  // Show old dashboard
  showOldDashboard();
}
```

That's it! 🎉

## Common Use Cases

### Roll Out a New Feature Gradually

```typescript
import { Zenmanage, ConfigBuilder, Context } from '@zenmanage/sdk';

const zenmanage = new Zenmanage(
  ConfigBuilder.create().withEnvironmentToken('cli_your_client_key_here').build()
);

// Create context with user information
const context = Context.single('user', userId, userName);

const betaAccess = await zenmanage.flags().withContext(context).single('beta-program');

if (betaAccess.isEnabled()) {
  // User is in beta program
  const features = getBetaFeatures();
}
```

**Note:** Call `withContext()` on the flag manager to ensure context is sent to the API when loading rules.

### A/B Testing

```typescript
import { Context, Attribute } from '@zenmanage/sdk';

const context = new Context('user', user.name, user.id, [
  new Attribute('country', [user.country]),
  new Attribute('plan', [user.subscriptionPlan]),
]);

const variant = await zenmanage.flags().withContext(context).single('checkout-flow');

if (variant.asString() === 'one-page') {
  renderOnePageCheckout();
} else {
  renderMultiPageCheckout();
}
```

### Percentage Rollouts

Gradually roll out features to a percentage of your users. The SDK handles bucketing automatically using a deterministic CRC32B hash — no manual bucket logic needed.

```typescript
import { Context } from '@zenmanage/sdk';

// Just provide a context with an identifier — the SDK does the rest
const context = Context.single('user', userId);

const flag = await zenmanage.flags().withContext(context).single('new-checkout-flow');

if (flag.isEnabled()) {
  // This user is in the rollout percentage
  renderNewCheckout();
} else {
  // This user is outside the rollout
  renderClassicCheckout();
}
```

**How it works:**

- Configure the rollout percentage (0–100%) and a unique salt in the Zenmanage dashboard
- The SDK hashes the UTF-8 bytes of `salt:contextIdentifier` to deterministically assign each user to a bucket (0–99), the same bucket the Zenmanage API computes
- Users whose bucket is below the percentage get the rollout value; others get the fallback
- The same user always gets the same result (deterministic), and increasing the percentage never removes previously included users
- Rollout rules can further refine targeting within the rollout group (e.g., only US users in the rollout)

> **Note:** A context `identifier` is required for bucketing. Without one, the user always receives the fallback value.

### Feature Toggles by Organization

```typescript
const orgContext = Context.single('organization', orgId, orgName);

const enterpriseFeatures = await zenmanage
  .flags()
  .withContext(orgContext)
  .single('enterprise-analytics');

if (enterpriseFeatures.isEnabled()) {
  showEnterpriseAnalytics();
}
```

### Using Default Values

```typescript
// Inline default (highest priority)
const flag = await zenmanage.flags().single('feature-flag', true);

console.log(flag.isEnabled()); // Returns true if flag not found

// Or use DefaultsCollection for multiple defaults
import { DefaultsCollection } from '@zenmanage/sdk';

const defaults = DefaultsCollection.fromObject({
  'new-ui': true,
  'api-version': 'v2',
  'max-items': 100,
});

const flagManager = zenmanage.flags().withDefaults(defaults);
const flag = await flagManager.single('new-ui');
```

### Get All Flags

```typescript
const allFlags = await zenmanage.flags().all();

for (const flag of allFlags) {
  console.log(`${flag.getKey()}: ${flag.getValue()}`);
}
```

`all()` lists the flags in the rules. A default is not added for a flag the rules don't hold. If the rules can't be loaded and there are none from an earlier load, `all()` lists the defaults you gave `withDefaults()` instead, or nothing if you gave none.

## Configuration Options

```typescript
const config = ConfigBuilder.create()
  .withEnvironmentToken('cli_your_client_key_here') // Browser/client runtime
  // For Node.js/server runtime use: .withEnvironmentToken('srv_your_server_key_here')
  .withCacheTtl(3600) // Cache TTL in seconds (default: 3600)
  .withCacheBackend('memory') // 'memory' or 'null' (default: 'memory')
  .withCache(customCacheInstance) // Custom Cache implementation (overrides cacheBackend)
  .withUsageReporting(true) // Enable usage tracking (default: true)
  .withApiEndpoint('https://api.zenmanage.com') // Custom API endpoint (default: api.zenmanage.com)
  .withLogger(customLogger) // Custom logger instance
  .build();

const zenmanage = new Zenmanage(config);
```

### Client Agent (for packages that wrap this SDK)

Every request carries an `X-ZEN-CLIENT-AGENT` header so the API can tell which SDK is calling. It defaults to `zenmanage-javascript/<version>` (or `zenmanage-javascript-node/<version>` with a server key). If you publish a package that wraps this SDK, such as a framework integration, report your own package instead:

```typescript
const config = ConfigBuilder.create()
  .withEnvironmentToken('cli_your_client_key_here')
  .withClientAgent('zenmanage-react') // Your package's registered agent name
  .withSdkVersion('1.0.0') // Your package's version (default: this SDK's version)
  .build();
```

The API only accepts agent names it knows about, so register a new one with Zenmanage before you ship. Names may contain letters, digits, `.`, `_` and `-`; `build()` throws a `ConfigurationError` otherwise.

### Configuration from Environment Variables (Node.js only)

```typescript
// Reads from environment variables:
// - ZENMANAGE_ENVIRONMENT_TOKEN
// - ZENMANAGE_CACHE_TTL
// - ZENMANAGE_CACHE_BACKEND
// - ZENMANAGE_CACHE_DIR
// - ZENMANAGE_ENABLE_USAGE_REPORTING
// - ZENMANAGE_API_ENDPOINT

const config = ConfigBuilder.fromEnvironment().build();
const zenmanage = new Zenmanage(config);
```

## Cache Backends

### Memory Cache (Default)

Best for: Most applications, serverless functions, browsers

```typescript
ConfigBuilder.create()
  .withEnvironmentToken('cli_your_client_key_here')
  .withCacheBackend('memory')
  .build();
```

Data is cached in memory for the lifetime of the application. Fastest option but data is lost on restart. Works everywhere (Node.js and browsers).

### Filesystem Cache (Node.js only)

Best for: Long-running Node.js servers

The filesystem cache is available from the `@zenmanage/sdk/node` entry point:

```typescript
import { Zenmanage, ConfigBuilder, FileSystemCache } from '@zenmanage/sdk/node';

const config = ConfigBuilder.create()
  .withEnvironmentToken('srv_your_server_key_here')
  .withCache(new FileSystemCache('/tmp/zenmanage-cache'))
  .withCacheTtl(7200)
  .build();
```

Data persists across application restarts. Only available in Node.js — it is not included in the default `@zenmanage/sdk` import to keep the browser bundle free of Node.js dependencies.

### Custom Cache

You can provide any object that implements the `Cache` interface via `.withCache()`:

```typescript
import type { Cache } from '@zenmanage/sdk';

class RedisCache implements Cache {
  async get(key: string): Promise<string | null> {
    /* ... */
  }
  async set(key: string, value: string, ttl?: number): Promise<void> {
    /* ... */
  }
  async has(key: string): Promise<boolean> {
    /* ... */
  }
  async delete(key: string): Promise<void> {
    /* ... */
  }
  async clear(): Promise<void> {
    /* ... */
  }
}

const config = ConfigBuilder.create()
  .withEnvironmentToken('cli_your_client_key_here')
  .withCache(new RedisCache())
  .build();
```

The cache only saves a request. If a read or a write fails, or takes longer than 5 seconds, the SDK logs a warning and goes on without it.

### Null Cache (No Caching)

Best for: Testing, debugging

```typescript
ConfigBuilder.create()
  .withEnvironmentToken('cli_your_client_key_here')
  .withCacheBackend('null')
  .build();
```

Fetches rules from API on every request. Useful for testing but not recommended for production.

## Context

Context allows you to pass information about the user, organization, or other entities that influence flag evaluation based on server-side rules.

### Simple Context

```typescript
import { Context } from '@zenmanage/sdk';

// Context with just identifier
const context = Context.single('user', 'user-123');

// Context with identifier and name
const context = Context.single('user', 'user-123', 'John Doe');
```

### Context with Attributes

```typescript
import { Context, Attribute } from '@zenmanage/sdk';

const context = new Context(
  'user', // type
  'John Doe', // name (optional)
  'user-123', // identifier (optional)
  [
    new Attribute('country', ['US']),
    new Attribute('plan', ['premium', 'annual']),
    new Attribute('signup_date', ['2024-01-15']),
  ]
);

const flag = await zenmanage.flags().withContext(context).single('premium-feature');
```

### Context Types

- **user**: Individual users
- **organization**: Companies or teams
- **session**: Browser or app sessions
- **device**: Physical devices
- **custom**: Any custom type you define

### Rule Targeting With Context Types

When rules target `context` or `segment`, the SDK compares the context `identifier` and, if present, the `type`. If a rule value omits `type` (or sets it to `null`), only the identifier is matched.

```typescript
const rules = [
  {
    clauses: [
      {
        attribute: 'context',
        operator: 'equals',
        value: { identifier: 'user-123', type: 'user' },
      },
    ],
    value: { value: { boolean: true } },
  },
  {
    clauses: [
      {
        attribute: 'segment',
        operator: 'equals',
        value: { identifier: 'shared-id', type: null },
      },
    ],
    value: { value: { boolean: true } },
  },
];
```

## Flag Types

### Boolean Flags

```typescript
const flag = await zenmanage.flags().single('feature-enabled');

if (flag.isEnabled()) {
  // Feature is enabled
}

// Or use asBool()
const enabled = flag.asBool();
```

### String Flags

```typescript
const flag = await zenmanage.flags().single('theme');

const theme = flag.asString();
console.log(theme); // 'dark', 'light', etc.
```

### Number Flags

```typescript
const flag = await zenmanage.flags().single('max-items');

const maxItems = flag.asNumber();
console.log(maxItems); // 100, 250, etc.
```

### JSON Flags

```typescript
// Structured configuration values (both JSON objects and JSON arrays are supported)
const theme = await zenmanage.flags().single('theme-config', { mode: 'light', accent: '#4f46e5' });

console.log(theme.asJson()); // { mode: 'light', accent: '#4f46e5' }
```

### Type-Safe Access

All flags have multiple accessor methods:

- `isEnabled()`: Boolean check (only true for boolean flags with value `true`)
- `asBool()`: The value of a boolean flag, `true` for every other flag type
- `asString()`: The value of a string flag, `""` for every other flag type
- `asNumber()`: The value of a number flag, `0` for every other flag type
- `asJson()`: Get value as decoded JSON (an object or array)
- `getValue()`: Get raw value

### Value Types & Cross-Type Coercion

A flag's `type` is one of `boolean`, `string`, `number`, or `json`. Calling the "wrong" accessor for a flag's type never throws. Each accessor only recognizes its own value wrapper and falls back to a safe zero value for every other type. It never converts between types: a string flag holding `"42"` reads as `0`, not `42`, and a number flag holding `0` reads as `true` through `asBool()`, not `false`.

| Called on →<br>Flag type ↓ | `asBool()` | `asString()` | `asNumber()` | `asJson()`        |
| -------------------------- | ---------- | ------------ | ------------ | ----------------- |
| `boolean`                  | the bool   | `""`         | `0`          | `{}`              |
| `string`                   | `true`     | the string   | `0`          | `{}`              |
| `number`                   | `true`     | `""`         | the number   | `{}`              |
| `json`                     | `true`     | `""`         | `0`          | the decoded value |

To read a boolean flag, use `isEnabled()`. It is `true` only for a boolean flag set to `true`, and `false` for every other flag type.

**Default values** passed to `single(key, defaultValue)` or `DefaultsCollection` are typed from the JavaScript value itself: a plain object or array becomes a `json`-typed flag (not stringified), so `asJson()` on a missing flag with an object/array default returns that value unchanged.

## Advanced Features

### Custom Logger

```typescript
import type { Logger } from '@zenmanage/sdk';

const customLogger: Logger = {
  debug: (msg, meta) => console.debug(msg, meta),
  info: (msg, meta) => console.info(msg, meta),
  warn: (msg, meta) => console.warn(msg, meta),
  error: (msg, meta) => console.error(msg, meta),
};

const config = ConfigBuilder.create()
  .withEnvironmentToken('srv_your_server_key_here')
  .withLogger(customLogger)
  .build();
```

### Force Refresh Rules

Rules are re-read automatically once `cacheTtl` has passed, so a long-running server picks up flag changes without a restart. Call `refreshRules()` to pick them up sooner.

```typescript
// Force refresh from API (bypasses cache)
await zenmanage.flags().refreshRules();
```

A refresh that fails throws a `FetchRulesError`, and the SDK keeps serving the rules it had. The error's `statusCode` is the HTTP status, if there was one.

```typescript
import { FetchRulesError } from '@zenmanage/sdk';

try {
  await zenmanage.flags().refreshRules();
} catch (error) {
  if (error instanceof FetchRulesError) {
    console.warn('Still serving the old rules:', error.message, error.statusCode);
  }
}
```

The SDK makes one rules load at a time. If you call `refreshRules()` while another load is running, the refresh starts when that load ends, and other refreshes called in the meantime share it. So the rules you get were always requested after your call.

`withContext()` and `withDefaults()` return a copy with its own context and defaults, and the copy shares the rules with the manager it came from. Making a copy for every request is cheap: the rules are parsed once per cache lifetime, not once per copy. `refreshRules()` on any of them refreshes all of them.

### When the Rules Can't Be Loaded

Loading the rules takes two requests: one to the API and one to the CDN. Each times out after 10 seconds. A 401, 403 or 404 fails the load at once, because asking again can't change the answer. Any other failure, such as a 429, a 5xx, a network error or a timeout, gets 3 attempts.

After a failed load:

- The SDK keeps serving the rules it already has. If it has none, it serves your defaults.
- It tries again after 30 seconds, or after `cacheTtl` if that is shorter. Evaluations until then don't ask for the rules. `refreshRules()` doesn't wait, and one that fails starts the 30 seconds again.
- It logs one warning that says why the load failed and what is served instead, however many evaluations were waiting for it. Each attempt logs its own.

`all()` and `single()` don't throw because the rules can't be loaded. With no rules, `all()` returns a flag for each default in your `DefaultsCollection` (none if you have no collection), and `single()` returns the default you gave it (or throws "Flag not found" if you gave none). To tell a failed load from one that worked, read `getLoadError()` after the call. It returns the error from the last failed load, and `null` once a load has succeeded. It returns the error even when the SDK still has rules from an earlier load to serve.

```typescript
const flags = await zenmanage.flags().all();
const loadError = zenmanage.flags().getLoadError();
if (loadError) {
  console.warn('Serving the last rules or your defaults:', loadError.message);
}
```

### Manual Usage Reporting

```typescript
const context = Context.single('user', 'user-123');

// Report that a flag was evaluated
await zenmanage.flags().reportUsage('feature-flag', context);
```

Usage reports, manual or automatic, never delay or fail an evaluation. A report that gets no answer within 5 seconds is dropped.

## TypeScript Support

The SDK is written in TypeScript and includes full type definitions:

```typescript
import type {
  Config,
  Logger,
  Cache,
  FlagType,
  FlagValue,
  ContextData,
  RulesResponse,
} from '@zenmanage/sdk';

const config: Config = {
  environmentToken: 'srv_test',
  cacheTtl: 3600,
  cacheBackend: 'memory',
};
```

## Browser Usage

The default `@zenmanage/sdk` entry point is fully browser-safe — it contains no Node.js built-ins (`fs`, `path`, `util`), so it works with any bundler (Webpack, Vite, Rollup, esbuild, etc.) and from a CDN.

```html
<!DOCTYPE html>
<html>
  <head>
    <script type="module">
      import { Zenmanage, ConfigBuilder } from 'https://cdn.skypack.dev/@zenmanage/sdk';

      const zenmanage = new Zenmanage(
        ConfigBuilder.create().withEnvironmentToken('srv_your_server_key_here').build()
      );

      const flag = await zenmanage.flags().single('new-ui');
      if (flag.isEnabled()) {
        document.body.classList.add('new-ui');
      }
    </script>
  </head>
  <body>
    <!-- Your content -->
  </body>
</html>
```

With a bundler (Webpack, Vite, etc.):

```typescript
import { Zenmanage, ConfigBuilder } from '@zenmanage/sdk';

const zenmanage = new Zenmanage(
  ConfigBuilder.create().withEnvironmentToken('srv_your_server_key_here').build()
);
```

> **Note:** `FileSystemCache` is only available from `@zenmanage/sdk/node`. In the browser, use the default in-memory cache or provide a custom `Cache` implementation.

## Error Handling

```typescript
import { EvaluationError } from '@zenmanage/sdk';

try {
  const flag = await zenmanage.flags().single('unknown-flag');
} catch (error) {
  if (error instanceof EvaluationError) {
    // Flag not found
    console.error('Flag not found:', error.message);
  }
}

// Or use default values to avoid errors
const flag = await zenmanage.flags().single('unknown-flag', false);
console.log(flag.isEnabled()); // false
```

`refreshRules()` is the only call that throws a `FetchRulesError`. See [When the Rules Can't Be Loaded](#when-the-rules-cant-be-loaded).

## Testing

The SDK is designed to be easily testable:

```typescript
import { Zenmanage, ConfigBuilder } from '@zenmanage/sdk';
import { vi } from 'vitest'; // or jest

// Mock the API client
vi.mock('@zenmanage/sdk', async () => {
  const actual = await vi.importActual('@zenmanage/sdk');
  return {
    ...actual,
    Zenmanage: vi.fn().mockImplementation(() => ({
      flags: () => ({
        single: vi.fn().mockResolvedValue({
          isEnabled: () => true,
          asString: () => 'test-value',
          asNumber: () => 42,
        }),
      }),
    })),
  };
});

test('feature flag enabled', async () => {
  const zenmanage = new Zenmanage(ConfigBuilder.create().withEnvironmentToken('srv_test').build());

  const flag = await zenmanage.flags().single('test-flag');
  expect(flag.isEnabled()).toBe(true);
});
```

## Best Practices

### 1. Initialize Once

Create a single Zenmanage instance and reuse it throughout your application:

```typescript
// zenmanage.ts (Node.js)
import { Zenmanage, ConfigBuilder } from '@zenmanage/sdk/node';

export const zenmanage = new Zenmanage(
  ConfigBuilder.create().withEnvironmentToken(process.env.ZENMANAGE_TOKEN!).build()
);

// zenmanage.ts (Browser)
import { Zenmanage, ConfigBuilder } from '@zenmanage/sdk';

export const zenmanage = new Zenmanage(
  ConfigBuilder.create().withEnvironmentToken('srv_your_server_key_here').build()
);

// other-file.ts
import { zenmanage } from './zenmanage';

const flag = await zenmanage.flags().single('feature');
```

### 2. Use Default Values

Always provide default values to ensure your application works even if the API is unavailable:

```typescript
const flag = await zenmanage.flags().single('feature', false);
```

### 3. Context Best Practices

- Always include context when evaluating flags that have targeting rules
- Use consistent attribute names across your application
- Keep attribute values simple (strings, numbers)

### 4. Cache Configuration

- Use **memory cache** for most applications, serverless, and browsers (default)
- Use **filesystem cache** for long-running Node.js servers (import from `@zenmanage/sdk/node`)
- Use **custom cache** (`.withCache()`) for Redis, IndexedDB, or other backends
- Use **null cache** only for testing/debugging

### 5. Error Handling

Always handle errors gracefully with try-catch or default values:

```typescript
try {
  const flag = await zenmanage.flags().single('feature');
  if (flag.isEnabled()) {
    // Enable feature
  }
} catch (error) {
  // Fallback to safe default
  console.error('Flag evaluation failed:', error);
}
```

## API Reference

### Zenmanage

Main SDK class.

**Methods:**

- `flags()`: Returns the FlagManager instance

### ConfigBuilder

Fluent builder for creating configuration.

**Methods:**

- `create()`: Create new builder
- `fromEnvironment()`: Create builder from environment variables (Node.js only)
- `withEnvironmentToken(token)`: Set environment token (required)
- `withCacheTtl(seconds)`: Set cache TTL
- `withCacheBackend(backend)`: Set cache backend (`'memory'` or `'null'`)
- `withCacheDirectory(path)`: Set cache directory (used with filesystem cache)
- `withCache(cache)`: Set a custom `Cache` instance (overrides `cacheBackend`)
- `withUsageReporting(enabled)`: Enable or disable usage tracking
- `withApiEndpoint(url)`: Set custom API endpoint
- `withLogger(logger)`: Set custom logger
- `withClientAgent(name)`: Override the client agent sent in `X-ZEN-CLIENT-AGENT` (for wrapper packages)
- `withSdkVersion(version)`: Set the version reported with the client agent (default: this SDK's version)
- `build()`: Build the configuration

### FlagManager

Manages flag evaluation.

**Methods:**

- `single(key, defaultValue?)`: Get a single flag by key
- `all()`: Get all flags. If the rules can't be loaded, the defaults from `withDefaults()`
- `withContext(context)`: Create new manager with context (shares the rules with this manager)
- `withDefaults(defaults)`: Create new manager with defaults (shares the rules with this manager)
- `refreshRules()`: Force refresh rules from API, for this manager and every copy of it. Throws a `FetchRulesError` and keeps the old rules if it fails
- `getLoadError()`: The error from the last failed rules load, or `null`. `all()` and `single()` don't throw when the rules can't be loaded, so read this to tell a failed load from one that worked
- `reportUsage(key, context?)`: Manually report flag usage

### Context

Represents evaluation context.

**Methods:**

- `single(type, identifier, name?)`: Create simple context
- `fromObject(data)`: Create from plain object
- `addAttribute(attribute)`: Add an attribute
- `getAttribute(key)`: Get an attribute
- `hasAttribute(key)`: Check if attribute exists
- `getAttributes()`: Get all attributes

### Flag

Represents a feature flag.

**Methods:**

- `isEnabled()`: Check if boolean flag is enabled
- `asBool()`: Get value as boolean
- `asString()`: Get value as string
- `asNumber()`: Get value as number
- `asJson()`: Get value as decoded JSON (an object or array)
- `getValue()`: Get raw value
- `getKey()`: Get flag key
- `getName()`: Get flag name
- `getType()`: Get flag type

## Examples

See the [examples](./examples) directory for more examples:

- [simple-flags.ts](./examples/simple-flags.ts) - Basic flag operations
- [context-based-flags.ts](./examples/context-based-flags.ts) - Using context for targeting
- [ab-testing.ts](./examples/ab-testing.ts) - A/B testing example
- [defaults.ts](./examples/defaults.ts) - Using default values
- [caching.ts](./examples/caching.ts) - Cache configuration examples
- [percentage-rollouts.ts](./examples/percentage-rollouts.ts) - SDK-side percentage rollouts

## Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines.

## License

MIT License - see [LICENSE](./LICENSE) for details.

## Support

- **Documentation**: [https://zenmanage.com/resources](https://zenmanage.com/resources)
- **Issues**: [GitHub Issues](https://github.com/zenmanage/zenmanage-javascript/issues)
- **Email**: hello@zenmanage.com

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for release history and changes.
