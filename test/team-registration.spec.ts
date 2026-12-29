import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { ConflictException } from '@nestjs/common';
import { Prisma, RegistrationStatus } from '@prisma/client';
import { TEST_USER_ID } from './helpers/auth-passport.fixture';
import {
  BRACKET_ID,
  createCompetitionFixture,
  makeProfile,
  TOURNAMENT_ID,
} from './helpers/competition.fixture';

type Fixture = ReturnType<typeof createCompetitionFixture>;

/** The first user is the captain. Every athlete has a stored GTI of 50 (bracket range 40-65). */
async function seedTeam(
  fixture: Fixture,
  userIds: readonly string[],
  linkByAthleteOnly = false,
): Promise<string> {
  const team = await fixture.prisma.team.create({
    data: { name: 'Campus XI', tournamentId: TOURNAMENT_ID, captainId: userIds[0] },
  });
  for (const userId of userIds) {
    const profile = fixture.state.profiles.get(userId) ?? makeProfile(userId);
    fixture.state.profiles.set(userId, profile);
    await fixture.prisma.teamMember.create({
      data: {
        teamId: team.id,
        userId: linkByAthleteOnly ? null : userId,
        athleteId: profile.id,
      },
    });
  }
  return team.id;
}

const roster = (...known: string[]): string[] => [
  ...known,
  ...Array.from({ length: 4 - known.length }, () => randomUUID()),
];

const register = (fixture: Fixture, userId: string, teamId?: string) =>
  fixture.services.brackets.registerForBracket(TOURNAMENT_ID, BRACKET_ID, userId, { teamId });

const confirmed = (fixture: Fixture) =>
  [...fixture.state.registrations.values()].filter(
    (row) => row.status === RegistrationStatus.CONFIRMED,
  );

function setPolicyScores(fixture: Fixture, scores: ReadonlyMap<string, number>): void {
  Object.assign(fixture.prisma, {
    $queryRaw: async (query: Prisma.Sql) =>
      query.values
        .map(String)
        .filter((userId) => scores.has(userId))
        .map((userId) => ({ userId, gti: scores.get(userId) })),
  });
}

const alreadyRegistered = (error: unknown): boolean => {
  assert.ok(error instanceof ConflictException);
  assert.match(error.message, /already has a confirmed registration/);
  return true;
};

describe('Team registration score policy', () => {
  it('rejects a team whose policy scores exceed the bracket even if stored scores fit', async () => {
    const fixture = createCompetitionFixture();
    const users = roster(TEST_USER_ID);
    const teamId = await seedTeam(fixture, users);
    setPolicyScores(fixture, new Map(users.map((id, index) => [id, index === 0 ? 50 : 90])));

    await assert.rejects(register(fixture, TEST_USER_ID, teamId), (error: unknown) => {
      assert.ok(error instanceof ConflictException);
      const response = error.getResponse() as Record<string, unknown>;
      assert.equal(response.code, 'SANDBAGGING_DETECTED');
      assert.equal(response.teamGti, 80);
      return true;
    });
    assert.equal(confirmed(fixture).length, 0);
  });

  it('stores the policy mean and falls back to the stored score without a policy row', async () => {
    const fixture = createCompetitionFixture();
    const users = roster(TEST_USER_ID);
    const teamId = await seedTeam(fixture, users);
    setPolicyScores(
      fixture,
      new Map([
        [users[1]!, 60],
        [users[2]!, 64],
      ]),
    );

    await register(fixture, TEST_USER_ID, teamId);
    assert.equal(fixture.state.teams.get(teamId)?.averageGti, 56);
  });
});

describe('Team registration overlap', () => {
  it('rejects a second team that shares an athlete with a confirmed team', async () => {
    for (const linkByAthleteOnly of [false, true]) {
      const fixture = createCompetitionFixture();
      const [shared, otherCaptain] = [randomUUID(), randomUUID()];
      const first = await seedTeam(fixture, roster(TEST_USER_ID, shared), linkByAthleteOnly);
      const second = await seedTeam(fixture, roster(otherCaptain, shared));

      await register(fixture, TEST_USER_ID, first);
      await assert.rejects(register(fixture, otherCaptain, second), alreadyRegistered);
      assert.deepEqual(
        confirmed(fixture).map((row) => row.teamId),
        [first],
      );
    }
  });

  it('rejects a team when its captain or a member is already registered solo', async () => {
    for (const soloIsCaptain of [true, false]) {
      const fixture = createCompetitionFixture();
      const member = randomUUID();
      const teamId = await seedTeam(fixture, roster(TEST_USER_ID, member));

      await register(fixture, soloIsCaptain ? TEST_USER_ID : member);
      await assert.rejects(register(fixture, TEST_USER_ID, teamId), alreadyRegistered);
      assert.equal(confirmed(fixture).length, 1);
    }
  });

  it('rejects solo entry for the captain and members of a confirmed team', async () => {
    const fixture = createCompetitionFixture();
    const member = randomUUID();
    const teamId = await seedTeam(fixture, roster(TEST_USER_ID, member));
    await register(fixture, TEST_USER_ID, teamId);

    for (const userId of [TEST_USER_ID, member])
      await assert.rejects(register(fixture, userId), alreadyRegistered);
    assert.equal(confirmed(fixture).length, 1);
  });

  it('returns the same registration when a confirmed team registers again', async () => {
    const fixture = createCompetitionFixture();
    const teamId = await seedTeam(fixture, roster(TEST_USER_ID));
    const first = await register(fixture, TEST_USER_ID, teamId);
    const second = await register(fixture, TEST_USER_ID, teamId);
    assert.equal(second.registrationId, first.registrationId);
  });

  it("reuses the captain's cancelled solo row instead of breaking the unique key", async () => {
    const fixture = createCompetitionFixture();
    const teamId = await seedTeam(fixture, roster(TEST_USER_ID));
    const solo = await register(fixture, TEST_USER_ID);
    fixture.state.registrations.get(solo.registrationId)!.status = RegistrationStatus.CANCELLED;

    const result = await register(fixture, TEST_USER_ID, teamId);
    assert.equal(result.registrationId, solo.registrationId);
    assert.equal(result.teamId, teamId);
    assert.equal(fixture.state.registrations.size, 1);
  });

  it('checks again after a serialization conflict, so a concurrent entry is seen', async () => {
    const fixture = createCompetitionFixture();
    const member = randomUUID();
    const teamId = await seedTeam(fixture, roster(TEST_USER_ID, member));
    fixture.state.failNextCommit = true;
    fixture.state.onBegin = (attempt) => {
      if (attempt !== 2) return;
      const id = randomUUID();
      fixture.state.registrations.set(id, {
        id,
        bracketId: BRACKET_ID,
        userId: member,
        teamId: null,
        status: RegistrationStatus.CONFIRMED,
        feePaid: new Prisma.Decimal(0),
        registeredAt: new Date(),
        metadata: null,
      });
    };

    await assert.rejects(register(fixture, TEST_USER_ID, teamId), alreadyRegistered);
    assert.equal(fixture.state.transactions, 2);
    assert.deepEqual(
      confirmed(fixture).map((row) => row.userId),
      [member],
    );
  });
});
