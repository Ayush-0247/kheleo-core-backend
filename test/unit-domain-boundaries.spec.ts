import 'reflect-metadata';
import { after, before, describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ConflictException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DrillSignatureVersion, Prisma, SportType } from '@prisma/client';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import {
  DrillRequest,
  DrillSignatureGuard,
  canonicalDrillPayload,
} from '../src/modules/drills/guards/drill-signature.guard';
import { SubmitDrillDto } from '../src/modules/drills/dto/submit-drill.dto';
import {
  ParticipationBracket,
  assertScoreFitsBracket,
} from '../src/modules/tournaments/participation-policy';
import { ATHLETE_ID, DRILL_SECRET, createSecurityFixture } from './helpers/security-gti.fixture';

const NOW_SECONDS = 1_800_000_000;

function guard(settings: Record<string, unknown>): DrillSignatureGuard {
  const config = {
    get: (key: string, fallback?: unknown): unknown => settings[key] ?? fallback,
  } as unknown as ConfigService;
  const prisma = {
    securityAuditLog: { create: async (): Promise<object> => ({}) },
  } as unknown as PrismaService;
  return new DrillSignatureGuard(config, prisma);
}

function drill(overrides: Partial<SubmitDrillDto> = {}): SubmitDrillDto {
  return {
    athlete_id: ATHLETE_ID,
    sport: SportType.CRICKET,
    drill_type: 'BOWLING',
    form_score: 80,
    frames_analyzed: 300,
    flaw_flags: [],
    joint_angles_summary: {},
    timestamp: NOW_SECONDS,
    ...overrides,
  };
}

async function submit(
  body: SubmitDrillDto,
  signed: SubmitDrillDto = body,
): Promise<DrillSignatureVersion | undefined> {
  const request = {
    body,
    user: { sub: ATHLETE_ID, role: 'ATHLETE' },
    headers: {
      'x-drill-signature': createHmac('sha256', DRILL_SECRET)
        .update(canonicalDrillPayload(ATHLETE_ID, signed))
        .digest('hex'),
      'x-drill-signed-fields': 'full-v2',
    },
  } as unknown as DrillRequest;
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  assert.equal(await guard({ 'auth.drillHmacSecret': DRILL_SECRET }).canActivate(context), true);
  return request.drillSignatureVersion;
}

const rejectedWith =
  (pattern: RegExp) =>
  (error: unknown): boolean =>
    error instanceof ForbiddenException && pattern.test(error.message);

describe('Drill HMAC verifier boundaries', () => {
  before(() => mock.timers.enable({ apis: ['Date'], now: NOW_SECONDS * 1000 }));
  after(() => mock.timers.reset());

  it('requires DRILL_HMAC_SECRET in production only', () => {
    assert.throws(
      () => guard({ 'app.nodeEnv': 'production' }),
      /DRILL_HMAC_SECRET must be configured in production/,
    );
    assert.doesNotThrow(() =>
      guard({ 'app.nodeEnv': 'production', 'auth.drillHmacSecret': DRILL_SECRET }),
    );
    assert.doesNotThrow(() => guard({ 'app.nodeEnv': 'development' }));
  });

  it('accepts a FULL_V2 signature whatever the key order', async () => {
    const signed = drill({ joint_angles_summary: { elbow: { min: 10, max: 90 }, knee: 45 } });
    const reordered = Object.fromEntries(
      Object.entries({
        ...signed,
        joint_angles_summary: { knee: 45, elbow: { max: 90, min: 10 } },
      }).reverse(),
    ) as unknown as SubmitDrillDto;
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(signed));
    assert.equal(await submit(reordered, signed), DrillSignatureVersion.FULL_V2);
  });

  it('rejects a changed value under a FULL_V2 signature', async () => {
    await assert.rejects(
      submit(
        drill({ joint_angles_summary: { knee: 46 } }),
        drill({ joint_angles_summary: { knee: 45 } }),
      ),
      rejectedWith(/payload tampered/),
    );
  });

  it('accepts timestamps 300 seconds away and rejects 301', async () => {
    for (const offset of [-300, 300]) await submit(drill({ timestamp: NOW_SECONDS + offset }));
    for (const offset of [-301, 301]) {
      await assert.rejects(
        submit(drill({ timestamp: NOW_SECONDS + offset })),
        rejectedWith(/timestamp expired/),
        `offset ${offset}`,
      );
    }
  });

  it('accepts 18000 analyzed frames and rejects 18001', async () => {
    await submit(drill({ frames_analyzed: 18000 }));
    await assert.rejects(
      submit(drill({ frames_analyzed: 18001 })),
      rejectedWith(/18000-frame limit/),
    );
  });
});

describe('Safety threshold boundaries', () => {
  const normal = { heart_rate: 90, spo2: 98, skin_temperature: 36.8 };
  const cases: ReadonlyArray<[Partial<typeof normal>, string]> = [
    [{ heart_rate: 185 }, 'NORMAL'],
    [{ heart_rate: 186 }, 'WARNING'],
    [{ heart_rate: 195 }, 'WARNING'],
    [{ heart_rate: 196 }, 'CRITICAL_ALERT'],
    [{ spo2: 93 }, 'NORMAL'],
    [{ spo2: 92.9 }, 'WARNING'],
    [{ spo2: 90 }, 'WARNING'],
    [{ spo2: 89.9 }, 'CRITICAL_ALERT'],
    [{ skin_temperature: 38.5 }, 'NORMAL'],
    [{ skin_temperature: 38.6 }, 'WARNING'],
    [{ skin_temperature: 39.5 }, 'WARNING'],
    [{ skin_temperature: 39.6 }, 'CRITICAL_ALERT'],
  ];

  for (const [vitals, expected] of cases) {
    it(`reports ${JSON.stringify(vitals)} as ${expected}`, async () => {
      const fixture = await createSecurityFixture();
      const result = await fixture.services.safety.processTelemetry({
        athlete_id: ATHLETE_ID,
        ...normal,
        ...vitals,
        timestamp: Date.now(),
      });
      assert.equal(result.status, expected);
      assert.equal(result.alert_triggered, expected !== 'NORMAL');
    });
  }
});

describe('Anti-sandbagging gatekeeper boundaries', () => {
  const bracket = {
    id: 'middle',
    tournamentId: 'tournament',
    minGti: new Prisma.Decimal(40),
    maxGti: new Prisma.Decimal(60),
  } as unknown as ParticipationBracket;
  const higherTier = { id: 'higher', tierName: 'Elite', minGti: 60.01, maxGti: 80 };

  /** Applies the same score filter that the real query sends to the database. */
  function check(score: number, others: ReadonlyArray<typeof higherTier> = []): Promise<void> {
    const transaction = {
      bracket: {
        findMany: async ({
          where,
        }: {
          where: { minGti: { lte: number }; maxGti: { gte: number } };
        }) =>
          others.filter(
            ({ minGti, maxGti }) => minGti <= where.minGti.lte && maxGti >= where.maxGti.gte,
          ),
      },
    } as unknown as Prisma.TransactionClient;
    return assertScoreFitsBracket(transaction, bracket, score);
  }

  async function conflict(promise: Promise<void>): Promise<Record<string, unknown>> {
    try {
      await promise;
    } catch (error: unknown) {
      assert.ok(error instanceof ConflictException);
      return error.getResponse() as Record<string, unknown>;
    }
    return assert.fail('Expected a ConflictException');
  }

  it('accepts a score exactly on the minimum or maximum', async () => {
    await check(40);
    await check(60);
  });

  it('rejects a score just below the minimum', async () => {
    assert.equal((await conflict(check(39.99)))['code'], 'BELOW_MINIMUM_TIER');
  });

  it('suggests the higher bracket that fits a score above the maximum', async () => {
    const body = await conflict(check(60.01, [higherTier]));
    assert.equal(body['code'], 'SANDBAGGING_DETECTED');
    assert.equal(body['suggestedBracketId'], 'higher');
    assert.equal(body['suggestedBracketTier'], 'Elite');
  });

  it('suggests nothing when no higher bracket fits', async () => {
    for (const body of [await conflict(check(60.01)), await conflict(check(80.01, [higherTier]))]) {
      assert.equal(body['code'], 'SANDBAGGING_DETECTED');
      assert.equal(body['suggestedBracketId'], null);
      assert.equal(body['suggestedBracketTier'], null);
    }
  });
});
