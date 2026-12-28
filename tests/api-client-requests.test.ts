import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiClient } from '../src/api-client';
import { FetchRulesError } from '../src/errors';
import type { Logger } from '../src/types';
import { createMockLogger } from './test-utils';

/**
 * ZEN-1761: how long a request may take, and how many a rules load makes. The rules
 * take two requests: the API says where the file is, then the CDN serves it.
 */

const API = 'https://api.example.com';
const CDN = 'https://cdn.example.com';
const RULES_TIMEOUT_MS = 10_000;
const USAGE_TIMEOUT_MS = 5_000;

type Answer = (options: RequestInit) => Promise<Response>;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

const metadata: Answer = async () => json({ data: { cdn: CDN, path: '/rules.json' } });
const rules: Answer = async () => json({ version: '1', flags: [] });
const status =
  (code: number): Answer =>
  async () =>
    json({ message: 'no' }, code);
const networkError: Answer = async () => {
  throw new TypeError('fetch failed');
};

/** Never answers. Like the real `fetch`, it rejects when its signal is aborted. */
const stalled: Answer = (options) =>
  new Promise((_, reject) => {
    options.signal?.addEventListener('abort', () => reject(options.signal?.reason));
  });

/** Answers with its headers, and then a body that never ends. */
const stalledBody: Answer = async () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
      },
    })
  );

/** Answers each request to the API and to the CDN, and records them. */
function stubFetch({ api = metadata, cdn = rules }: { api?: Answer; cdn?: Answer } = {}) {
  const requests: Array<{ to: 'api' | 'cdn'; signal: AbortSignal | null | undefined }> = [];

  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, options: RequestInit) => {
      const to = url.startsWith(CDN) ? 'cdn' : 'api';
      requests.push({ to, signal: options.signal });
      return to === 'cdn' ? cdn(options) : api(options);
    })
  );

  return {
    requests,
    count: (to: 'api' | 'cdn') => requests.filter((request) => request.to === to).length,
  };
}

const createClient = (logger: Logger = createMockLogger()) =>
  new ApiClient('srv_test', API, logger, true);

/** Runs every timer until the load ends, and returns the error it ended with. */
async function failedLoad(client = createClient()): Promise<FetchRulesError> {
  const load = client.getRules().then(
    () => {
      throw new Error('The rules loaded');
    },
    (error: FetchRulesError) => error
  );
  await vi.runAllTimersAsync();
  return load;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Timeout of a rules request', () => {
  it.each([
    ['the API stalls', { api: stalled }, 'API metadata request timed out after 10 seconds'],
    ['the API stalls in the body', { api: stalledBody }, 'API metadata request timed out'],
    ['the CDN stalls', { cdn: stalled }, 'CDN request timed out after 10 seconds'],
    ['the CDN stalls in the body', { cdn: stalledBody }, 'CDN request timed out'],
  ])('gives up after 10 seconds when %s, and tries again', async (_title, answers, message) => {
    const { requests, count } = stubFetch(answers);
    const to = 'api' in answers ? 'api' : 'cdn';
    const load = createClient()
      .getRules()
      .catch((error: FetchRulesError) => error);

    await vi.advanceTimersByTimeAsync(RULES_TIMEOUT_MS - 1);
    expect(count(to)).toBe(1);
    expect(requests.at(-1)?.signal?.aborted).toBe(false);

    // The end of the timeout, and of the short delay before the second attempt
    await vi.advanceTimersByTimeAsync(1);
    expect(requests.filter((request) => request.to === to)[0].signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(count(to)).toBe(2);

    await vi.runAllTimersAsync();
    const error = await load;

    expect(count(to)).toBe(3);
    expect(error).toBeInstanceOf(FetchRulesError);
    expect((error as FetchRulesError).message).toContain(message);
    expect((error as FetchRulesError).statusCode).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives each request 10 seconds of its own', async () => {
    const after =
      (ms: number, answer: Answer): Answer =>
      async (options) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return answer(options);
      };
    const { count } = stubFetch({ api: after(9_000, metadata), cdn: after(9_000, rules) });
    const load = createClient().getRules();

    await vi.advanceTimersByTimeAsync(18_000);

    await expect(load).resolves.toMatchObject({ version: '1' });
    expect([count('api'), count('cdn')]).toEqual([1, 1]);
  });

  it('recovers when a later attempt is answered', async () => {
    const answers = [stalled, metadata];
    stubFetch({ api: (options) => answers.shift()!(options) });
    const load = createClient().getRules();

    await vi.runAllTimersAsync();

    await expect(load).resolves.toMatchObject({ version: '1' });
  });

  it.each([
    ['works', {}],
    ['is refused', { api: status(401) }],
    ['cannot reach the CDN', { cdn: networkError }],
    ['gets rules it cannot read', { cdn: async () => new Response('{') }],
  ])('leaves no timer behind when the load %s', async (_title, answers) => {
    stubFetch(answers);
    const load = createClient()
      .getRules()
      .catch(() => null);

    // Only the delays between attempts: a timeout left running would show after them
    await vi.advanceTimersByTimeAsync(400);
    await load;

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Timeout of a usage report', () => {
  it.each([
    ['stalls', stalled],
    ['stalls in the body of its answer', stalledBody],
  ])('gives up after 5 seconds when it %s, without a second try', async (_title, api) => {
    const { requests } = stubFetch({ api });
    const logger = createMockLogger();

    // Not awaited by the caller for longer than it takes to send
    await createClient(logger).reportUsage('a');

    await vi.advanceTimersByTimeAsync(USAGE_TIMEOUT_MS - 1);
    expect(requests).toHaveLength(1);
    expect(requests[0].signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(requests[0].signal?.aborted).toBe(true);
    expect(logger.debug).toHaveBeenCalledWith('Failed to report usage', {
      error: 'Usage report timed out after 5 seconds',
    });

    await vi.runAllTimersAsync();
    expect(requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['is accepted', status(200)],
    ['is refused', status(500)],
    ['cannot be sent', networkError],
  ])('leaves no timer behind when it %s', async (_title, api) => {
    stubFetch({ api });

    await createClient().reportUsage('a');
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Where fetch refuses the signal of the global AbortController', () => {
  // jsdom and happy-dom bring their own, and with several test tools `fetch` stays Node's
  class ForeignAbortController {
    signal = { aborted: false };
    abort() {
      this.signal.aborted = true;
    }
  }

  const asNode =
    (answer: Answer): Answer =>
    async (options) => {
      void new Request(API, options);
      return answer(options);
    };

  beforeEach(() => {
    vi.stubGlobal('AbortController', ForeignAbortController);
  });

  it('loads the rules and reports usage without a signal', async () => {
    const { requests } = stubFetch({ api: asNode(metadata), cdn: asNode(rules) });
    const logger = createMockLogger();
    const client = createClient(logger);

    await expect(client.getRules()).resolves.toMatchObject({ version: '1' });
    await client.reportUsage('a');
    await vi.advanceTimersByTimeAsync(0);

    // Each is refused with the signal, before it is sent, and then made without it
    expect(requests.map(({ to, signal }) => [to, signal !== undefined])).toEqual([
      ['api', true],
      ['api', false],
      ['cdn', true],
      ['cdn', false],
      ['api', true],
      ['api', false],
    ]);
    expect(logger.debug).not.toHaveBeenCalledWith('Failed to report usage', expect.anything());
  });

  it('still stops waiting after 10 seconds', async () => {
    const { requests } = stubFetch({ api: asNode(stalled) });

    const error = await failedLoad();

    expect(requests.filter(({ signal }) => signal === undefined)).toHaveLength(3);
    expect(error.message).toContain('timed out after 10 seconds');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('A request that its timeout aborted', () => {
  it('is not made again without a signal', async () => {
    // What Chrome says, which has the word that a refused signal is known by
    const { requests } = stubFetch({
      api: (options) =>
        new Promise((_, reject) => {
          options.signal?.addEventListener('abort', () =>
            reject(new DOMException('signal is aborted without reason', 'AbortError'))
          );
        }),
    });

    await failedLoad();

    expect(requests).toHaveLength(3);
  });
});

describe('Attempts of a rules load', () => {
  it.each([401, 403, 404])('asks once when the API answers %i', async (code) => {
    const { count } = stubFetch({ api: status(code) });

    const error = await failedLoad();

    expect([count('api'), count('cdn')]).toEqual([1, 0]);
    expect(error).toBeInstanceOf(FetchRulesError);
    expect(error.statusCode).toBe(code);
    expect(error.message).toBe(
      `Failed to fetch rules: API metadata request failed with status ${code}`
    );
  });

  it.each([401, 403, 404])('asks once when the CDN answers %i', async (code) => {
    const { count } = stubFetch({ cdn: status(code) });

    const error = await failedLoad();

    expect([count('api'), count('cdn')]).toEqual([1, 1]);
    expect(error).toBeInstanceOf(FetchRulesError);
    expect(error.statusCode).toBe(code);
    expect(error.message).toBe(`Failed to fetch rules: CDN request failed with status ${code}`);
  });

  it.each([400, 429, 500, 502, 503])('asks 3 times when the API answers %i', async (code) => {
    const { count } = stubFetch({ api: status(code) });

    const error = await failedLoad();

    expect([count('api'), count('cdn')]).toEqual([3, 0]);
    expect(error.statusCode).toBe(code);
    expect(error.message).toBe(
      `Failed to fetch rules after 3 attempts: API metadata request failed with status ${code}`
    );
  });

  it.each([400, 429, 500, 502, 503])('asks 3 times when the CDN answers %i', async (code) => {
    const { count } = stubFetch({ cdn: status(code) });

    const error = await failedLoad();

    expect([count('api'), count('cdn')]).toEqual([3, 3]);
    expect(error.statusCode).toBe(code);
    expect(error.message).toBe(
      `Failed to fetch rules after 3 attempts: CDN request failed with status ${code}`
    );
  });

  it.each([
    ['the API cannot be reached', { api: networkError }, [3, 0], 'fetch failed'],
    ['the CDN cannot be reached', { cdn: networkError }, [3, 3], 'fetch failed'],
    ['the API sends no address', { api: async () => json({}) }, [3, 0], 'missing cdn or path'],
    ['the CDN sends no rules', { cdn: async () => json({}) }, [3, 3], 'Invalid response format'],
  ])('asks 3 times when %s', async (_title, answers, counts, message) => {
    const { count } = stubFetch(answers);

    const error = await failedLoad();

    expect([count('api'), count('cdn')]).toEqual(counts);
    expect(error).toBeInstanceOf(FetchRulesError);
    expect(error.message).toContain(message);
    expect(error.statusCode).toBeUndefined();
  });

  it('stops at a 401 that follows another failure, and counts the attempts it made', async () => {
    const answers = [status(500), status(401)];
    const { count } = stubFetch({ api: (options) => answers.shift()!(options) });

    const error = await failedLoad();

    expect(count('api')).toBe(2);
    expect(error.statusCode).toBe(401);
    expect(error.message).toBe(
      'Failed to fetch rules after 2 attempts: API metadata request failed with status 401'
    );
  });

  it('carries the status of the last attempt only', async () => {
    const answers = [status(500), status(500), networkError];
    stubFetch({ api: (options) => answers.shift()!(options) });

    expect((await failedLoad()).statusCode).toBeUndefined();
  });

  it('has the word "rules" in every warning', async () => {
    const logger = createMockLogger();

    stubFetch({ api: status(500) });
    await failedLoad(createClient(logger));
    stubFetch({ cdn: status(404) });
    await failedLoad(createClient(logger));

    const messages = vi.mocked(logger.warn).mock.calls.map(([message]) => message);
    expect(messages).toHaveLength(4);
    expect(messages.filter((message) => !/rules/.test(message))).toEqual([]);
    expect(messages.at(-1)).not.toContain('/3');
    expect(logger.error).not.toHaveBeenCalled();
  });
});
