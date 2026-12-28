import 'reflect-metadata';
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaExceptionFilter } from '../src/common/filters/prisma-exception.filter';
import { Rfc7807ExceptionFilter } from '../src/common/filters/rfc7807-exception.filter';

Logger.overrideLogger(false);

interface Captured {
  status?: number;
  contentType?: string;
  body: Record<string, unknown>;
}

function run(
  filter: { catch(exception: unknown, host: ArgumentsHost): void },
  exception: unknown,
): Captured {
  const captured: Captured = { body: {} };
  const response = {
    status(code: number) {
      captured.status = code;
      return response;
    },
    header(_name: string, value: string) {
      captured.contentType = value;
      return response;
    },
    send(body: Record<string, unknown>) {
      captured.body = body;
      return response;
    },
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({ url: '/api/v1/test' }),
    }),
  } as unknown as ArgumentsHost;
  filter.catch(exception, host);
  return captured;
}

function prismaError(
  code: string,
  meta?: Record<string, unknown>,
): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('test error', {
    code,
    clientVersion: 'test',
    meta,
  });
}

describe('Rfc7807ExceptionFilter', () => {
  const filter = new Rfc7807ExceptionFilter();

  it('returns problem details without leaking statusCode', () => {
    const result = run(filter, new NotFoundException('Athlete not found'));
    assert.equal(result.status, 404);
    assert.equal(result.contentType, 'application/problem+json');
    const { timestamp, ...body } = result.body;
    assert.ok(!Number.isNaN(Date.parse(timestamp as string)));
    assert.deepEqual(body, {
      type: 'https://api.kheleo.com/errors/http-404',
      title: 'Not Found',
      status: 404,
      detail: 'Athlete not found',
      instance: '/api/v1/test',
    });
  });

  it('does not let the exception payload overwrite standard fields', () => {
    const { status, body } = run(
      filter,
      new HttpException(
        {
          error: 'Conflict',
          message: 'Real detail',
          type: 'fake-type',
          title: 'Fake title',
          status: 200,
          detail: 'Fake detail',
          instance: '/fake',
          timestamp: 'fake-time',
        },
        409,
      ),
    );
    assert.equal(status, 409);
    assert.equal(body['type'], 'https://api.kheleo.com/errors/http-409');
    assert.equal(body['title'], 'Conflict');
    assert.equal(body['status'], 409);
    assert.equal(body['detail'], 'Real detail');
    assert.equal(body['instance'], '/api/v1/test');
    assert.notEqual(body['timestamp'], 'fake-time');
  });

  it('keeps custom fields from the exception payload', () => {
    const { body } = run(
      filter,
      new ConflictException({
        code: 'SANDBAGGING_DETECTED',
        error: 'Conflict',
        message: 'GTI too high',
        athleteGti: 72,
      }),
    );
    assert.equal(body['code'], 'SANDBAGGING_DETECTED');
    assert.equal(body['athleteGti'], 72);
  });

  it('lists validation errors as invalidParams', () => {
    const { body } = run(filter, new BadRequestException(['email must be an email']));
    assert.equal(body['detail'], 'Validation failed for one or more fields.');
    assert.deepEqual(body['invalidParams'], [{ name: 'email', reason: 'email must be an email' }]);
  });

  it('hides the message of unexpected errors', () => {
    const { status, body } = run(filter, new Error('secret internals'));
    assert.equal(status, 500);
    assert.equal(body['detail'], 'An unexpected error occurred.');
  });
});

describe('PrismaExceptionFilter', () => {
  const filter = new PrismaExceptionFilter();

  it('formats the P2002 target for lists, strings and missing values', () => {
    const cases: ReadonlyArray<[Record<string, unknown> | undefined, string]> = [
      [{ target: ['email', 'phone'] }, 'email, phone'],
      [{ target: 'users_email_key' }, 'users_email_key'],
      [{ target: null }, 'unknown field'],
      [undefined, 'unknown field'],
    ];
    for (const [meta, expected] of cases) {
      const { status, body } = run(filter, prismaError('P2002', meta));
      assert.equal(status, 409);
      assert.equal(body['detail'], `A record with that unique value already exists (${expected}).`);
    }
  });

  it('maps known error codes to HTTP statuses', () => {
    const cases: ReadonlyArray<[string, number]> = [
      ['P2000', 400],
      ['P2003', 400],
      ['P2023', 400],
      ['P2025', 404],
      ['P2034', 409],
      ['P9999', 500],
    ];
    for (const [code, expected] of cases) {
      const { status, contentType, body } = run(filter, prismaError(code));
      assert.equal(status, expected, code);
      assert.equal(contentType, 'application/problem+json');
      assert.equal(body['status'], expected);
      assert.equal(body['type'], `https://api.kheleo.com/errors/prisma-${code}`);
    }
  });
});
