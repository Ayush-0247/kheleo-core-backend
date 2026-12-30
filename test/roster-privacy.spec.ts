import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FreeAgentStatus } from '@prisma/client';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { QueueProducerService } from '../src/infrastructure/queues/queue-producer.service';
import { MatchmakingGateway } from '../src/modules/matchmaking/matchmaking.gateway';
import { MatchmakingService } from '../src/modules/matchmaking/matchmaking.service';
import { TEST_USER_ID } from './helpers/auth-passport.fixture';
import { BRACKET_ID, createCompetitionFixture, TOURNAMENT_ID } from './helpers/competition.fixture';

const EMAIL = 'private@fixture.test';
const PHONE = '+919876543210';

function assertNoContactDetails(value: unknown): void {
  const json = JSON.stringify(value);
  assert.ok(!json.includes('@'), 'an email address leaked');
  assert.ok(!json.includes(PHONE), 'a phone number leaked');
}

describe('Roster privacy', () => {
  it('names matched members by profile name in ROSTER_FORMED, never by email or phone', async () => {
    const fixture = createCompetitionFixture();
    const named = fixture.addCandidate('BATSMAN');
    fixture.state.names.set(named.userId, ' Riya Sharma ');
    const blank = fixture.addCandidate('BOWLER');
    fixture.state.names.set(blank.userId, '   ');
    fixture.addCandidate('ALL_ROUNDER');
    fixture.addCandidate('WICKETKEEPER');

    assert.equal(
      await fixture.services.matchmaking.processBracketPool(TOURNAMENT_ID, BRACKET_ID),
      true,
    );

    const roster = fixture.state.events[0]!.roster;
    const nameOf = (userId: string) => roster.find((member) => member.user_id === userId)?.name;
    assert.equal(nameOf(named.userId), 'Riya Sharma');
    assert.equal(nameOf(blank.userId), 'Athlete');
    assert.equal(roster.filter((member) => member.name === 'Athlete').length, 3);
    assertNoContactDetails(fixture.state.events);
  });

  it('does not read or return teammate contact details in the queue status', async () => {
    let query: unknown;
    const member = (userId: string, name: string | null) => ({
      userId,
      athleteId: null,
      assignedRole: 'BATSMAN',
      user: { name, email: EMAIL, phone: PHONE, athleteProfile: { currentGti: 60 } },
    });
    const prisma = {
      freeAgentRegistration: {
        findFirst: async (args: unknown) => {
          query = args;
          return {
            id: 'registration',
            userId: TEST_USER_ID,
            tournamentId: TOURNAMENT_ID,
            bracketId: BRACKET_ID,
            sport: 'CRICKET',
            primaryRole: 'BATSMAN',
            secondaryRole: null,
            status: FreeAgentStatus.MATCHED,
            matchedTeamId: 'team',
            joinedAt: new Date(),
            matchedTeam: {
              name: 'Campus XI',
              members: [member(TEST_USER_ID, 'Riya Sharma'), member('teammate', null)],
            },
          };
        },
      },
    } as unknown as PrismaService;
    const service = new MatchmakingService(
      prisma,
      {} as QueueProducerService,
      {} as MatchmakingGateway,
    );

    const status = await service.getQueueStatus(TOURNAMENT_ID, BRACKET_ID, TEST_USER_ID);

    assert.deepEqual(
      status.roster?.map((entry) => entry.name),
      ['Riya Sharma', 'Athlete'],
    );
    assertNoContactDetails(status);
    assert.doesNotMatch(JSON.stringify(query), /email|phone/);
  });

  it('refuses to emit a roster without members instead of broadcasting it to everyone', async () => {
    const gateway = new MatchmakingGateway({} as never, {} as never);
    gateway.server = {
      to: () => assert.fail('nothing should be emitted'),
    } as never;
    await assert.rejects(
      gateway.emitRosterFormed({
        team_id: 'team',
        team_name: 'Team',
        bracket_id: BRACKET_ID,
        roster: [],
      }),
      /no members/,
    );
  });

  it('leaves the allowed origins to the CORS_ORIGINS adapter configuration', () => {
    const options = Reflect.getMetadata('websockets:gateway_options', MatchmakingGateway) as {
      namespace?: string;
      cors?: unknown;
    };
    assert.equal(options.namespace, '/ws/matchmaking');
    assert.equal(options.cors, undefined);
  });
});
