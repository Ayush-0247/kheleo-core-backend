import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  Logger,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { firstValueFrom, of } from 'rxjs';
import {
  FRESH_IDEMPOTENCY_KEY,
  IdempotencyInterceptor,
} from '../src/common/interceptors/idempotency.interceptor';
import { RedisService } from '../src/infrastructure/cache/redis.service';
import { PrismaService } from '../src/infrastructure/database/prisma.service';

Logger.overrideLogger(false);

const KEY = 'idempotency-key-0001';
const USER_ID = '11111111-1111-4111-8111-111111111111';

interface StoredRecord {
  readonly key: string;
  readonly userId: string | null;
  readonly route: string;
  readonly responseCode: number;
  readonly responseBody: unknown;
  expiresAt: Date;
}

interface RequestOptions {
  readonly key?: string;
  readonly body?: unknown;
  readonly url?: string;
  readonly userId?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly handler?: () => void;
}

function createHarness() {
  const values = new Map<string, string>();
  const records = new Map<string, StoredRecord>();
  const state = {
    values,
    records,
    executions: 0,
    failRedisSet: false,
    failDatabaseWrite: false,
    failDatabaseRead: false,
    beforeLock: undefined as (() => void) | undefined,
  };
  const redis = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => {
      if (state.failRedisSet) throw new Error('Redis write failed');
      values.set(key, value);
    },
    setnx: async (key: string, value: string) => {
      state.beforeLock?.();
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    del: async (key: string) => void values.delete(key),
    deleteIfValueMatches: async (key: string, value: string) =>
      values.get(key) === value && values.delete(key),
  } as unknown as RedisService;
  const prisma = {
    idempotencyRecord: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        if (state.failDatabaseRead) throw new Error('Database read failed');
        return records.get(where.key) ?? null;
      },
      upsert: async ({ where, create }: { where: { key: string }; create: StoredRecord }) => {
        if (state.failDatabaseWrite) throw new Error('Database write failed');
        records.set(where.key, create);
      },
    },
  } as unknown as PrismaService;
  const interceptor = new IdempotencyInterceptor(redis, new Reflector(), prisma);
  const next: CallHandler = {
    handle: () => {
      state.executions += 1;
      return of({ sequence: state.executions });
    },
  };

  const start = async (options: RequestOptions = {}) => {
    const reply = {
      statusCode: 201,
      headers: {} as Record<string, string>,
      header: (name: string, value: string) => {
        reply.headers[name] = value;
        return reply;
      },
      status: (code: number) => {
        reply.statusCode = code;
        return reply;
      },
    };
    const request = {
      method: 'POST',
      url: options.url ?? '/api/v1/free-agents/join',
      body: options.body ?? { role: 'BOWLER' },
      ip: '127.0.0.1',
      user: options.userId ? { sub: options.userId } : undefined,
      headers: { 'idempotency-key': options.key ?? KEY, ...options.headers },
    };
    const context = {
      getHandler: () => options.handler ?? start,
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => reply }),
    } as unknown as ExecutionContext;
    return { response: await interceptor.intercept(context, next), reply };
  };
  const run = async (options?: RequestOptions) => {
    const { response, reply } = await start(options);
    return { body: await firstValueFrom(response), reply };
  };
  const locks = () => [...values.keys()].filter((key) => key.startsWith('lock:'));
  return { state, start, run, locks };
}

describe('Idempotency-Key validation', () => {
  it('accepts 16 to 128 characters and rejects longer keys before touching Redis', async () => {
    const { run, state } = createHarness();
    await run({ key: 'k'.repeat(16) });
    await run({ key: 'k'.repeat(128) });
    state.values.clear();
    for (const key of ['k'.repeat(15), 'k'.repeat(129), 'k'.repeat(50_000)])
      await assert.rejects(run({ key }), BadRequestException);
    assert.equal(state.executions, 2);
    assert.equal(state.values.size, 0);
  });

  it('rejects whitespace, control and non-ASCII characters', async () => {
    const { run, state } = createHarness();
    for (const character of [' ', '\t', '\n', '\u0000', '\u007f', 'é'])
      await assert.rejects(run({ key: `idempotency-key${character}0001` }), BadRequestException);
    assert.equal(state.executions, 0);
  });
});

describe('In-flight idempotency lock', () => {
  it('tells a duplicate request from a reused key with a different payload', async () => {
    const { start, run, state, locks } = createHarness();
    const first = await start();
    await assert.rejects(run(), /currently being processed/);
    await assert.rejects(run({ body: { role: 'BATSMAN' } }), (error: unknown) => {
      assert.ok(error instanceof ConflictException);
      assert.match(error.message, /different payload/);
      return true;
    });
    await firstValueFrom(first.response);
    assert.equal(state.executions, 1);
    assert.deepEqual(locks(), []);
  });

  it('replays a response that was stored between the first read and the lock', async () => {
    const { run, state, locks } = createHarness();
    await run();
    const [entry] = [...state.values.entries()];
    state.values.clear();
    state.beforeLock = () => void state.values.set(...entry!);

    const { body, reply } = await run();
    assert.deepEqual(body, { sequence: 1 });
    assert.equal(reply.headers['X-Cache-Lookup'], 'IDEMPOTENT_HIT');
    assert.equal(state.executions, 1);
    assert.deepEqual(locks(), []);
  });
});

describe('Failed Redis write after the handler has committed', () => {
  it('stores the response in the database and replays it', async () => {
    const { run, state, locks } = createHarness();
    const url = `/api/v1/free-agents/join?note=${'x'.repeat(400)}`;
    state.failRedisSet = true;
    await run({ userId: USER_ID, url });
    assert.deepEqual(locks(), []);

    const [record] = [...state.records.values()];
    assert.match(record!.key, /^[0-9a-f]{64}$/);
    assert.equal(record!.userId, USER_ID);
    assert.equal(record!.route.length, 255);

    const { body, reply } = await run({ userId: USER_ID, url });
    assert.deepEqual(body, { sequence: 1 });
    assert.equal(reply.statusCode, 201);
    assert.equal(reply.headers['X-Cache-Lookup'], 'IDEMPOTENT_HIT');
    await assert.rejects(run({ userId: USER_ID, url, body: {} }), /different request payload/);
    assert.equal(state.executions, 1);
    assert.deepEqual(locks(), []);
  });

  it('ignores an expired database record', async () => {
    const { run, state } = createHarness();
    state.failRedisSet = true;
    await run();
    [...state.records.values()][0]!.expiresAt = new Date(Date.now() - 1);
    await run();
    assert.equal(state.executions, 2);
  });

  it('keeps the lock when the database write fails too, so a retry cannot run again', async () => {
    const { run, state, locks } = createHarness();
    state.failRedisSet = true;
    state.failDatabaseWrite = true;
    assert.deepEqual((await run()).body, { sequence: 1 });
    assert.equal(locks().length, 1);
    await assert.rejects(run(), /currently being processed/);
    assert.equal(state.executions, 1);
  });

  it('does not run the handler, or keep the lock, when the database cannot be read', async () => {
    const { run, state, locks } = createHarness();
    state.failDatabaseRead = true;
    await assert.rejects(run(), /Database read failed/);
    assert.equal(state.executions, 0);
    assert.deepEqual(locks(), []);
  });

  it('never stores responses of handlers that require a fresh execution', async () => {
    const { run, state, locks } = createHarness();
    const handler = () => undefined;
    SetMetadata(FRESH_IDEMPOTENCY_KEY, true)(handler);
    state.failRedisSet = true;
    await run({ handler });
    await run({ handler });
    assert.equal(state.executions, 2);
    assert.equal(state.records.size, 0);
    assert.deepEqual(locks(), []);
  });
});

describe('Unauthenticated idempotency scope', () => {
  it('uses the client IP signed by the BFF instead of the shared proxy address', async () => {
    const previous = process.env.BFF_PROXY_SECRET;
    process.env.BFF_PROXY_SECRET = 'bff-test-secret';
    try {
      const { run, state } = createHarness();
      const signed = (ip: string) => {
        const timestamp = String(Date.now());
        const key = createHmac('sha256', 'bff-test-secret')
          .update('kheleo/bff-client-ip/v1')
          .digest();
        return {
          'x-kheleo-client-ip': ip,
          'x-kheleo-client-timestamp': timestamp,
          'x-kheleo-client-signature': createHmac('sha256', key)
            .update(`${timestamp}\n${ip}`)
            .digest('hex'),
        };
      };
      await run({ headers: signed('203.0.113.1') });
      await run({ headers: signed('203.0.113.2') });
      await run({ headers: signed('203.0.113.1') });
      assert.equal(state.executions, 2);
    } finally {
      if (previous === undefined) delete process.env.BFF_PROXY_SECRET;
      else process.env.BFF_PROXY_SECRET = previous;
    }
  });
});
