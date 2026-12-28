import type { FlagValue, Logger, RulesResponse } from './types';
import type { Context } from './context';
import { FetchRulesError, InvalidRulesError } from './errors';
import { version as SDK_VERSION } from '../package.json';
import { SERVER_KEY_PREFIX } from './config';

/**
 * Metadata response from the API containing CDN information
 */
interface FlagMetadataResponse {
  data: {
    cdn: string;
    path: string;
  };
}

const CLIENT_AGENT = 'zenmanage-javascript';
// The API's key-type check for /v1/flag-json keys off X-ZEN-CLIENT-AGENT
// per SDK family and can't otherwise tell a Node.js server-key caller apart
// from a browser client-key one, since both run this same package — so the
// agent string itself carries that distinction for server keys.
const NODE_SERVER_CLIENT_AGENT = 'zenmanage-javascript-node';
const DEFAULT_API_ENDPOINT = 'https://api.zenmanage.com';
const RULES_PATH = '/v1/flag-json';
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 100;
/** How long each request for the rules may take, reading the body included. */
const RULES_TIMEOUT_SECONDS = 10;
const USAGE_TIMEOUT_SECONDS = 5;
/**
 * A bad key, a suspended account or a missing file. Asking again can't change the answer, so a
 * rules load that gets one of these fails at once.
 */
const REJECTION_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

/**
 * Overrides for the X-ZEN-CLIENT-AGENT header, for packages that wrap this SDK and report
 * themselves instead of the auto-detected default.
 */
export interface ClientIdentity {
  agent?: string;
  version?: string;
}

/**
 * API client for communicating with the Zenmanage service
 */
export class ApiClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(
    environmentToken: string,
    apiEndpoint: string = DEFAULT_API_ENDPOINT,
    private readonly logger: Logger,
    private readonly enableUsageReporting: boolean = true,
    clientIdentity: ClientIdentity = {}
  ) {
    this.baseUrl = apiEndpoint;
    const defaultAgent = environmentToken.startsWith(SERVER_KEY_PREFIX)
      ? NODE_SERVER_CLIENT_AGENT
      : CLIENT_AGENT;
    const clientAgent = clientIdentity.agent ?? defaultAgent;
    const sdkVersion = clientIdentity.version ?? SDK_VERSION;
    this.headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-ZEN-API-KEY': environmentToken,
      'X-ZEN-CLIENT-AGENT': `${clientAgent}/${sdkVersion}`,
    };
  }

  /**
   * Fetch the rules: the API says where the rules file is, then the file is downloaded from the
   * CDN. Each request times out after 10 seconds.
   *
   * A 401, 403 or 404 from either request fails at once. Any other failure gets 3 attempts.
   *
   * @throws FetchRulesError with the HTTP status of the last attempt, if a status is why it failed
   */
  async getRules(): Promise<RulesResponse> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.fetchRulesOnce(attempt);
      } catch (error) {
        const { message } = error as Error;
        const statusCode = error instanceof FetchRulesError ? error.statusCode : undefined;
        const rejected = statusCode !== undefined && REJECTION_STATUSES.has(statusCode);

        this.logger.warn(
          rejected
            ? 'Failed to fetch rules, not trying again'
            : `Failed to fetch rules (attempt ${attempt}/${MAX_ATTEMPTS})`,
          { error: message }
        );

        if (rejected || attempt === MAX_ATTEMPTS) {
          const attempts = attempt === 1 ? '' : ` after ${attempt} attempts`;
          throw new FetchRulesError(`Failed to fetch rules${attempts}: ${message}`, statusCode);
        }
      }

      const delay = RETRY_DELAY_MS * Math.pow(2, attempt - 1);
      this.logger.debug(`Retrying after ${delay}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS})`);
      await this.delay(delay);
    }
  }

  /**
   * One attempt at both requests.
   */
  private async fetchRulesOnce(attempt: number): Promise<RulesResponse> {
    // Step 1: Fetch metadata from API to get CDN URL
    this.logger.debug('Fetching rules metadata from API', {
      endpoint: `${this.baseUrl}${RULES_PATH}`,
      attempt,
    });

    const cdnUrl = await this.getCdnRulesUrl();

    // Step 2: Fetch actual rules from CDN
    this.logger.debug('Fetching rules from CDN', { url: cdnUrl });

    const data = await this.fetchJson('CDN request', cdnUrl, { Accept: 'application/json' });

    if (!this.isValidRulesResponse(data)) {
      throw new InvalidRulesError('Invalid response format from CDN');
    }

    this.logger.info('Successfully fetched rules from CDN', {
      size: JSON.stringify(data).length,
      flags: data.flags.length,
    });

    return data;
  }

  /**
   * Report flag usage to the API. Returns once the report is on its way. A report that fails, or
   * gets no full answer within 5 seconds, is dropped.
   */
  async reportUsage(key: string, context?: Context, defaultValue?: FlagValue): Promise<void> {
    this.logger.debug(`reportUsage called for flag: ${key}`, {
      enableUsageReporting: this.enableUsageReporting,
      hasContext: !!context,
      hasDefaultValue: defaultValue !== undefined,
    });

    if (!this.enableUsageReporting) {
      this.logger.debug('Usage reporting disabled, skipping HTTP call');
      return;
    }

    try {
      const url = `${this.baseUrl}/v1/flags/${encodeURIComponent(key)}/usage`;
      const headers = { ...this.headers };

      // Send context as header only when it carries identifying targeting data
      if (context && this.shouldSendContext(context)) {
        headers['X-ZEN-CONTEXT'] = JSON.stringify(context.toJSON());
      }

      // Send the default value the client fell back to, keyed by flag key
      // (the API accepts a comma-delimited flag list, so the header is a map)
      if (defaultValue !== undefined) {
        headers['X-ZEN-DEFAULT-VALUE'] = JSON.stringify({ [key]: defaultValue });
      }

      this.logger.debug(`Sending reportUsage request to ${url}`, { method: 'POST' });

      // Fire and forget - don't wait for response
      this.request(
        'Usage report',
        url,
        { method: 'POST', headers },
        USAGE_TIMEOUT_SECONDS,
        // Read to its end, so the connection is free again and a body that stalls times out too
        (response) => response.text()
      ).catch((error) => {
        this.logger.debug('Failed to report usage', { error: error.message });
      });
    } catch (error) {
      // Silently ignore usage reporting errors
      this.logger.debug('Failed to report usage', { error: (error as Error).message });
    }
  }

  private shouldSendContext(context: Context): boolean {
    return !(
      context.getType() === 'anonymous' &&
      context.getName() === undefined &&
      context.getIdentifier() === undefined &&
      context.getAttributes().length === 0
    );
  }

  /**
   * Get the CDN URL for rules from the API metadata endpoint
   */
  private async getCdnRulesUrl(): Promise<string> {
    const metadata = await this.fetchJson(
      'API metadata request',
      `${this.baseUrl}${RULES_PATH}`,
      this.headers
    );

    if (!this.isValidMetadataResponse(metadata)) {
      throw new InvalidRulesError('API response missing cdn or path fields');
    }

    const { cdn, path } = metadata.data;

    if (typeof cdn !== 'string' || typeof path !== 'string') {
      throw new InvalidRulesError('cdn or path fields are not strings');
    }

    if (!cdn.startsWith('https://')) {
      throw new InvalidRulesError('CDN URL must use HTTPS');
    }

    return cdn + path;
  }

  /**
   * Validate the metadata response structure
   */
  private isValidMetadataResponse(data: unknown): data is FlagMetadataResponse {
    if (typeof data !== 'object' || data === null) {
      return false;
    }

    const obj = data as Record<string, unknown>;

    if (typeof obj.data !== 'object' || obj.data === null) {
      return false;
    }

    const dataObj = obj.data as Record<string, unknown>;

    return 'cdn' in dataObj && 'path' in dataObj;
  }

  /**
   * Validate the rules response structure
   */
  private isValidRulesResponse(data: unknown): data is RulesResponse {
    if (typeof data !== 'object' || data === null) {
      return false;
    }

    const obj = data as Record<string, unknown>;

    if (typeof obj.version !== 'string') {
      return false;
    }

    if (!Array.isArray(obj.flags)) {
      return false;
    }

    return true;
  }

  /**
   * GET a JSON document. `name` is what the request is called in errors.
   */
  private fetchJson(name: string, url: string, headers: Record<string, string>): Promise<unknown> {
    return this.request(
      name,
      url,
      { method: 'GET', headers },
      RULES_TIMEOUT_SECONDS,
      async (response) => {
        if (!response.ok) {
          throw new FetchRulesError(
            `${name} failed with status ${response.status}`,
            response.status
          );
        }

        return response.json();
      }
    );
  }

  /**
   * Make a request and read its response with `read`, both within one timeout.
   *
   * The timeout is a race as well as an aborted signal, so it also holds where aborting does
   * nothing, such as with a `fetch` that ignores its signal. `AbortSignal.timeout()` would be
   * shorter, but React Native doesn't have it.
   */
  private async request<T>(
    name: string,
    url: string,
    options: RequestInit,
    timeoutSeconds: number,
    read: (response: Response) => Promise<T>
  ): Promise<T> {
    const controller = this.createAbortController(url);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${name} timed out after ${timeoutSeconds} seconds`));
        controller?.abort();
      }, timeoutSeconds * 1000);
    });

    try {
      return await Promise.race([
        this.fetch(url, controller ? { ...options, signal: controller.signal } : options).then(
          read
        ),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * An `AbortController` whose signal `fetch` takes, or null if there is none. A test tool that
   * runs in jsdom can have jsdom's `AbortController` next to Node's `fetch`, which refuses that
   * signal, so every request would fail. `Request` refuses it too, without sending anything.
   */
  private createAbortController(url: string): AbortController | null {
    try {
      const controller = new AbortController();
      const { signal } = new Request(url, { signal: controller.signal });
      return signal ? controller : null;
    } catch {
      return null;
    }
  }

  /**
   * Fetch wrapper that works in both browser and Node.js
   */
  private async fetch(url: string, options: RequestInit): Promise<Response> {
    // In browser, use native fetch
    if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
      return window.fetch(url, options);
    }

    // In Node.js, use native fetch (Node 22+) or throw error
    if (typeof globalThis.fetch === 'function') {
      return globalThis.fetch(url, options);
    }

    throw new Error('fetch is not available. Please use Node.js 22+ or a polyfill like node-fetch');
  }

  /**
   * Simple delay utility
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
