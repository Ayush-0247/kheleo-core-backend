import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  UNCONNECTED_BIOMECHANICAL_CAP,
  biomechanicalScoreForWatch,
} from '../src/modules/gti/biomechanical-policy';
import {
  computeCompositeGtiScore,
  evaluateGtiBreakdown,
  resolveProfileComponentScores,
} from '../src/modules/gti/gti-score-reconciliation';

type BreakdownInput = Parameters<typeof evaluateGtiBreakdown>[0];

const evaluate = (
  overrides: Partial<BreakdownInput> = {},
): ReturnType<typeof evaluateGtiBreakdown> =>
  evaluateGtiBreakdown({
    biomechanicalScore: 0,
    wearableScore: 0,
    matchPerformanceScore: 0,
    drillsCount: 0,
    sessionsCount: 0,
    healthAlertsCount: 0,
    matchesCount: 0,
    totalPassportMatches: 0,
    ...overrides,
  });

const weights = ({ w1, w2, w3 }: ReturnType<typeof evaluate>): number[] => [w1, w2, w3];

describe('biomechanicalScoreForWatch', () => {
  it('clamps a watch-qualified score to 0-100', () => {
    const cases: ReadonlyArray<[number, number]> = [
      [-0.01, 0],
      [0, 0],
      [0.01, 0.01],
      [99.99, 99.99],
      [100, 100],
      [100.01, 100],
    ];
    for (const [score, expected] of cases)
      assert.equal(biomechanicalScoreForWatch(score, true), expected, `score ${score}`);
  });

  it('caps the score at 35 without a qualified watch', () => {
    assert.equal(UNCONNECTED_BIOMECHANICAL_CAP, 35);
    const cases: ReadonlyArray<[number, number]> = [
      [-1, 0],
      [34.99, 34.99],
      [35, 35],
      [35.01, 35],
      [100, 35],
    ];
    for (const [score, expected] of cases)
      assert.equal(biomechanicalScoreForWatch(score, false), expected, `score ${score}`);
  });

  it('treats NaN and infinite scores as unmeasured', () => {
    for (const score of [NaN, Infinity, -Infinity]) {
      assert.equal(biomechanicalScoreForWatch(score, true), 0);
      assert.equal(biomechanicalScoreForWatch(score, false), 0);
    }
  });
});

describe('computeCompositeGtiScore', () => {
  it('applies the 35/25/40 weights by default', () => {
    assert.equal(computeCompositeGtiScore(100, 0, 0), 35);
    assert.equal(computeCompositeGtiScore(0, 100, 0), 25);
    assert.equal(computeCompositeGtiScore(0, 0, 100), 40);
    assert.equal(computeCompositeGtiScore(80, 60, 70), 71);
  });

  it('clamps the total to 0-100', () => {
    assert.equal(computeCompositeGtiScore(0, 0, 0), 0);
    assert.equal(computeCompositeGtiScore(100, 100, 100), 100);
    assert.equal(computeCompositeGtiScore(-10, -10, -10), 0);
    assert.equal(computeCompositeGtiScore(150, 150, 150), 100);
    assert.equal(computeCompositeGtiScore(Infinity, 0, 0), 100);
    assert.equal(computeCompositeGtiScore(-Infinity, 0, 0), 0);
  });

  it('rounds to two decimals and accepts custom weights', () => {
    assert.equal(computeCompositeGtiScore(33.333, 0, 0), 11.67);
    assert.equal(computeCompositeGtiScore(10, 20, 30, { w1: 0, w2: 0, w3: 1 }), 30);
  });
});

describe('resolveProfileComponentScores', () => {
  it('replaces missing and non-finite values with 0', () => {
    const zero = { currentGti: 0, biomechanicalScore: 0, wearableScore: 0, matchPerfScore: 0 };
    assert.deepEqual(resolveProfileComponentScores({}), zero);
    for (const value of [null, NaN, Infinity, -Infinity]) {
      assert.deepEqual(
        resolveProfileComponentScores({
          gti: value,
          currentGti: value,
          biomechanicalScore: value,
          trainingConsistencyScore: value,
          wearableScore: value,
          matchPerformanceScore: value,
          matchPerfScore: value,
        }),
        zero,
      );
    }
  });

  it('prefers measured columns over legacy ones', () => {
    assert.deepEqual(
      resolveProfileComponentScores({
        gti: 61,
        currentGti: '30.00',
        biomechanicalScore: 40,
        trainingConsistencyScore: 72,
        wearableScore: '55.00',
        matchPerformanceScore: 81,
        matchPerfScore: '65.00',
      }),
      { currentGti: 61, biomechanicalScore: 40, wearableScore: 72, matchPerfScore: 81 },
    );
  });
});

describe('evaluateGtiBreakdown weights', () => {
  it('uses the full weights when all three modalities are present', () => {
    const result = evaluate({
      biomechanicalScore: 80,
      wearableScore: 60,
      matchPerformanceScore: 70,
      drillsCount: 1,
      sessionsCount: 1,
      matchesCount: 1,
      watchQualified: true,
    });
    assert.deepEqual(weights(result), [0.35, 0.25, 0.4]);
    assert.equal(result.gti, 71);
    assert.equal(result.provisional, false);
  });

  it('gives a single modality the whole weight', () => {
    const drills = evaluate({ biomechanicalScore: 80, drillsCount: 1, watchQualified: true });
    assert.deepEqual(weights(drills), [1, 0, 0]);
    assert.equal(drills.gti, 80);

    const wearable = evaluate({ wearableScore: 60, sessionsCount: 1 });
    assert.deepEqual(weights(wearable), [0, 1, 0]);
    assert.equal(wearable.gti, 60);

    const matches = evaluate({ matchPerformanceScore: 70, matchesCount: 1 });
    assert.deepEqual(weights(matches), [0, 0, 1]);
    assert.equal(matches.gti, 70);
  });

  it('normalizes the weights across two modalities', () => {
    const drills = { biomechanicalScore: 80, drillsCount: 1, watchQualified: true };
    const wearable = { wearableScore: 60, sessionsCount: 1 };
    const matches = { matchPerformanceScore: 70, matchesCount: 1 };
    const cases: ReadonlyArray<[Partial<BreakdownInput>, number[], number]> = [
      [{ ...drills, ...wearable }, [0.5833, 0.4167, 0], 71.67],
      [{ ...drills, ...matches }, [0.4667, 0, 0.5333], 74.67],
      [{ ...wearable, ...matches }, [0, 0.3846, 0.6154], 66.15],
    ];
    for (const [input, expectedWeights, expectedGti] of cases) {
      const result = evaluate(input);
      assert.deepEqual(weights(result), expectedWeights);
      assert.equal(result.gti, expectedGti);
    }
  });

  it('returns the onboarding baseline when nothing is measured', () => {
    const result = evaluate({ onboardingGti: 42 });
    assert.equal(result.gti, 42);
    assert.deepEqual(weights(result), [0, 0, 0]);
    assert.equal(result.isUnmeasuredOnboarding, true);
    assert.equal(result.provisional, true);
  });

  it('does not count a health alert as a measurement', () => {
    const result = evaluate({ healthAlertsCount: 3 });
    assert.equal(result.hasWearableData, false);
    assert.equal(result.isUnmeasuredOnboarding, true);
  });

  it('applies the watch cap before calculating the GTI', () => {
    const input = { biomechanicalScore: 90, drillsCount: 1 };
    assert.equal(evaluate({ ...input, watchQualified: false }).gti, 35);
    assert.equal(evaluate({ ...input, watchQualified: true }).gti, 90);
  });
});
