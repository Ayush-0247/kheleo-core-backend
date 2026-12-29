import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  ConflictException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { Observable, catchError, concatMap, defer, from, of, throwError } from 'rxjs';
import { isUUID } from 'class-validator';
import { Prisma } from '@prisma/client';
import { RedisService } from '../../infrastructure/cache/redis.service';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { FastifyRequest, FastifyReply } from 'fastify';
import * as crypto from 'node:crypto';
import { Reflector } from '@nestjs/core';

import { clientIp } from '../auth/client-ip';
import { canonicalJson } from '../crypto/canonical-json';

export const FRESH_IDEMPOTENCY_KEY = 'idempotency:require-fresh-execution';

interface IdempotentRequest extends FastifyRequest {
  readonly user?: { readonly sub: string };
}

interface CachedIdempotentResponse {
  readonly fingerprint: string;
  readonly statusCode: number;
  readonly body: unknown;
}

interface PersistTarget {
  readonly redisKey: string;
  readonly route: string;
  readonly userId?: string;
}

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private static readonly TTL_SECONDS = 86400;
  private static readonly LOCK_TTL_SECONDS = 300;
  private static readonly MIN_KEY_LENGTH = 16;
  private static readonly MAX_KEY_LENGTH = 128;
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(
    private readonly redis: RedisService,
    private readonly reflector: Reflector = new Reflector(),
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const req = http.getRequest<IdempotentRequest>();
    const res = http.getResponse<FastifyReply>();

    const idempotencyHeader = req.headers['idempotency-key'];
    const idempotencyKey = Array.isArray(idempotencyHeader)
      ? idempotencyHeader[0]
      : idempotencyHeader;

    if (req.method === 'GET' || req.method === 'HEAD') {
      return next.handle();
    }

    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required.');
    }

    if (idempotencyKey.length < IdempotencyInterceptor.MIN_KEY_LENGTH) {
      throw new BadRequestException('Idempotency-Key must be at least 16 characters long.');
    }

    if (idempotencyKey.length > IdempotencyInterceptor.MAX_KEY_LENGTH) {
      throw new BadRequestException('Idempotency-Key must be at most 128 characters long.');
    }

    if (!/^[\x21-\x7e]+$/.test(idempotencyKey)) {
      throw new BadRequestException(
        'Idempotency-Key must contain only visible ASCII characters without spaces.',
      );
    }

    const deviceHeader = req.headers['x-device-signature'];
    const deviceSignature = Array.isArray(deviceHeader) ? deviceHeader[0] : deviceHeader;
    const actorScope = req.user?.sub ?? deviceSignature ?? clientIp(req);
    const fingerprint = crypto
      .createHash('sha256')
      .update(
        canonicalJson({ actorScope, method: req.method, url: req.url, body: req.body ?? null }),
      )
      .digest('hex');
    const redisKey = `idempotency:${actorScope}:${req.method}:${req.url}:${idempotencyKey}`;
    const freshExecution =
      this.reflector.get<boolean>(FRESH_IDEMPOTENCY_KEY, context.getHandler()) === true;
    if (!freshExecution) {
      const cached = await this.readCached(redisKey);
      if (cached) return this.replay(cached, fingerprint, res);
    }

    const lockKey = `lock:${redisKey}`;
    // The fingerprint lets a concurrent request tell a duplicate from a reused key.
    const lockOwnerToken = `${crypto.randomUUID()}:${fingerprint}`;
    const acquired = await this.redis.setnx(
      lockKey,
      lockOwnerToken,
      IdempotencyInterceptor.LOCK_TTL_SECONDS,
    );
    if (!acquired) {
      const activeFingerprint = (await this.redis.get(lockKey))?.split(':')[1];
      if (activeFingerprint && activeFingerprint !== fingerprint) {
        throw new ConflictException(
          'Idempotency-Key is already in use by a request with a different payload.',
        );
      }
      throw new ConflictException(
        'A request with this Idempotency-Key is currently being processed.',
      );
    }

    if (!freshExecution) {
      // Look again under the lock: another request may have finished since the first read, or
      // its response may only be in the database because Redis refused the write.
      try {
        const completed = (await this.readCached(redisKey)) ?? (await this.readDurable(redisKey));
        if (completed) {
          const replayed = this.replay(completed, fingerprint, res);
          await this.releaseLock(lockKey, lockOwnerToken);
          return replayed;
        }
      } catch (error: unknown) {
        await this.releaseLock(lockKey, lockOwnerToken);
        throw error;
      }
    }

    return defer(() => next.handle()).pipe(
      concatMap((responseBody: unknown) =>
        from(
          this.cacheResponse(
            { redisKey, route: `${req.method} ${req.url}`, userId: req.user?.sub },
            lockKey,
            lockOwnerToken,
            fingerprint,
            res,
            responseBody,
            !freshExecution,
          ),
        ),
      ),
      catchError((error: unknown) =>
        from(this.releaseLock(lockKey, lockOwnerToken)).pipe(
          concatMap(() => throwError(() => error)),
        ),
      ),
    );
  }

  private async readCached(redisKey: string): Promise<CachedIdempotentResponse | null> {
    const cached = await this.redis.get(redisKey);
    if (!cached) return null;
    try {
      return JSON.parse(cached) as CachedIdempotentResponse;
    } catch {
      await this.redis.del(redisKey);
      return null;
    }
  }

  private async readDurable(redisKey: string): Promise<CachedIdempotentResponse | null> {
    const record = await this.prisma?.idempotencyRecord.findUnique({
      where: { key: this.recordKey(redisKey) },
      select: { responseCode: true, responseBody: true, expiresAt: true },
    });
    if (!record || record.expiresAt.getTime() <= Date.now()) return null;
    const { fingerprint, body } = record.responseBody as { fingerprint: string; body?: unknown };
    return { fingerprint, statusCode: record.responseCode, body };
  }

  private replay(
    cached: CachedIdempotentResponse,
    fingerprint: string,
    response: FastifyReply,
  ): Observable<unknown> {
    if (cached.fingerprint !== fingerprint) {
      throw new ConflictException(
        'Idempotency-Key was already used with a different request payload.',
      );
    }
    void response.header('X-Cache-Lookup', 'IDEMPOTENT_HIT');
    void response.status(cached.statusCode);
    return of(cached.body);
  }

  /** The Redis key holds the full scope and can exceed the 128-character column, so hash it. */
  private recordKey(redisKey: string): string {
    return crypto.createHash('sha256').update(redisKey).digest('hex');
  }

  private async cacheResponse(
    target: PersistTarget,
    lockKey: string,
    lockOwnerToken: string,
    fingerprint: string,
    response: FastifyReply,
    body: unknown,
    persist: boolean,
  ): Promise<unknown> {
    const payload: CachedIdempotentResponse = {
      fingerprint,
      statusCode: response.statusCode,
      body,
    };

    if (!persist || (await this.persistResponse(target, payload))) {
      await this.releaseLock(lockKey, lockOwnerToken);
    }
    return body;
  }

  /**
   * The handler has already committed, so a lost response would let a retry run it again.
   * Falls back to PostgreSQL. If that fails too, the caller keeps the lock until it expires.
   */
  private async persistResponse(
    { redisKey, route, userId }: PersistTarget,
    payload: CachedIdempotentResponse,
  ): Promise<boolean> {
    try {
      await this.redis.set(redisKey, JSON.stringify(payload), IdempotencyInterceptor.TTL_SECONDS);
      return true;
    } catch (error: unknown) {
      this.logger.error(`Failed to cache idempotent response for ${redisKey}: ${String(error)}`);
    }

    try {
      if (!this.prisma) throw new Error('No database is available.');
      const key = this.recordKey(redisKey);
      const data = {
        userId: isUUID(userId) ? userId : null,
        route: route.slice(0, 255),
        responseCode: payload.statusCode,
        responseBody: JSON.parse(
          JSON.stringify({ fingerprint: payload.fingerprint, body: payload.body }),
        ) as Prisma.InputJsonObject,
        expiresAt: new Date(Date.now() + IdempotencyInterceptor.TTL_SECONDS * 1000),
      };
      await this.prisma.idempotencyRecord.upsert({
        where: { key },
        create: { key, ...data },
        update: data,
      });
      return true;
    } catch (error: unknown) {
      this.logger.error(
        `Failed to store idempotent response for ${redisKey}, keeping its lock: ${String(error)}`,
      );
      return false;
    }
  }

  private async releaseLock(lockKey: string, lockOwnerToken: string): Promise<void> {
    try {
      await this.redis.deleteIfValueMatches(lockKey, lockOwnerToken);
    } catch (error: unknown) {
      this.logger.error(`Failed to release idempotency lock: ${String(error)}`);
    }
  }
}
