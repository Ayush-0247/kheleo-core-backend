import 'reflect-metadata';
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { MatchmakingService } from '../src/modules/matchmaking/matchmaking.service';
import {
  RoleCandidate,
  RoleSlotRequirement,
  matchRoleSlots,
} from '../src/modules/matchmaking/role-matcher';

interface Player extends RoleCandidate {
  readonly id: string;
  readonly gti: number;
}

const player = (
  id: string,
  primaryRole: string,
  secondaryRole: string | null = null,
  gti = 50,
): Player => ({ id, primaryRole, secondaryRole, gti });

const batsman: RoleSlotRequirement = { slotName: 'BATSMAN', rolePattern: /BAT/i };
const bowler: RoleSlotRequirement = { slotName: 'BOWLER', rolePattern: /BOWL/i };

const bounds = (
  minGti: number,
  maxGti: number,
): { minGti: number; maxGti: number; score: (candidate: Player) => number } => ({
  minGti,
  maxGti,
  score: (candidate) => candidate.gti,
});

const summary = (
  result: ReturnType<typeof matchRoleSlots<Player>>,
): Array<[string, string]> | undefined =>
  result?.map(({ slotName, candidate }) => [slotName, candidate.id]);

describe('matchRoleSlots roles', () => {
  it('matches players by primary role', () => {
    const pool = [player('a', 'BOWLER'), player('b', 'BATSMAN')];
    assert.deepEqual(summary(matchRoleSlots(pool, [batsman, bowler])), [
      ['BATSMAN', 'b'],
      ['BOWLER', 'a'],
    ]);
  });

  it('uses a secondary role when no primary role fits', () => {
    const pool = [player('a', 'BATSMAN', 'BOWLER'), player('b', 'BATSMAN')];
    assert.deepEqual(summary(matchRoleSlots(pool, [batsman, bowler])), [
      ['BATSMAN', 'b'],
      ['BOWLER', 'a'],
    ]);
  });

  it('returns null when a slot has no player with that role', () => {
    const pool = [player('a', 'BATSMAN'), player('b', 'BATSMAN')];
    assert.equal(matchRoleSlots(pool, [batsman, bowler]), null);
  });
});

describe('matchRoleSlots pool size', () => {
  it('returns null when there are fewer players than slots', () => {
    assert.equal(matchRoleSlots([], [batsman]), null);
    assert.equal(matchRoleSlots([player('a', 'BATSMAN', 'BOWLER')], [batsman, bowler]), null);
  });
});

describe('matchRoleSlots GTI bounds', () => {
  const pool = [player('a', 'BATSMAN', null, 40), player('b', 'BOWLER', null, 60)];

  it('accepts a team whose mean GTI is exactly on a bound', () => {
    assert.ok(matchRoleSlots(pool, [batsman, bowler], bounds(50, 70)));
    assert.ok(matchRoleSlots(pool, [batsman, bowler], bounds(30, 50)));
  });

  it('returns null when no team can satisfy the bounds', () => {
    assert.equal(matchRoleSlots(pool, [batsman, bowler], bounds(50.01, 70)), null);
    assert.equal(matchRoleSlots(pool, [batsman, bowler], bounds(30, 49.99)), null);
    assert.equal(matchRoleSlots(pool, [batsman, bowler], bounds(70, 30)), null);
  });

  it('rejects a GTI that is not finite', () => {
    for (const gti of [NaN, Infinity]) {
      assert.throws(
        () => matchRoleSlots([player('a', 'BATSMAN', null, gti)], [batsman], bounds(0, 100)),
        /Candidate GTI must be finite/,
      );
    }
  });
});

describe('matchRoleSlots identity', () => {
  const withIdentity = {
    ...bounds(0, 100),
    identity: (candidate: Player): string => candidate.id,
  };

  it('never puts the same person in two slots', () => {
    const duplicate = [player('same', 'BATSMAN'), player('same', 'BOWLER')];
    assert.equal(matchRoleSlots(duplicate, [batsman, bowler], withIdentity), null);
  });

  it('fills the other slot with a different person when one is available', () => {
    const pool = [player('same', 'BATSMAN'), player('same', 'BOWLER'), player('other', 'BATSMAN')];
    assert.deepEqual(summary(matchRoleSlots(pool, [batsman, bowler], withIdentity)), [
      ['BATSMAN', 'other'],
      ['BOWLER', 'same'],
    ]);
  });
});

describe('KABADDI and generic sport slots', () => {
  // Building the slots is pure, so the service needs no real dependencies here.
  const service = new MatchmakingService({} as never, {} as never, {} as never);
  const squad = (size: number): Player[] =>
    Array.from({ length: size }, (_, index) =>
      player(`p${index + 1}`, index % 2 ? 'RAIDER' : 'DEFENDER'),
    );

  for (const sport of ['KABADDI', 'BADMINTON']) {
    it(`fills a seven-player ${sport} team with players of any role`, () => {
      const slots = service['getSlotRequirements'](sport, 7);
      const result = matchRoleSlots(squad(7), slots);
      assert.ok(result);
      assert.deepEqual(
        result.map(({ slotName }) => slotName),
        [1, 2, 3, 4, 5, 6, 7].map((number) => `PLAYER_${number}`),
      );
      assert.equal(new Set(result.map(({ candidate }) => candidate.id)).size, 7);
      assert.equal(matchRoleSlots(squad(6), slots), null);
    });
  }

  it('defaults to five players when no team size is given', () => {
    assert.equal(service['getSlotRequirements']('KABADDI').length, 5);
  });
});
