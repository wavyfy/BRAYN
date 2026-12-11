import { describe, expect, it } from 'vitest';
import { assertLoopbackDatabaseUrl } from './assert-loopback-database';

describe('assertLoopbackDatabaseUrl', () => {
  it.each(['postgres://u:p@127.0.0.1:55432/db', 'postgresql://u@[::1]:5432/db'])('accepts %s', (url) => {
    expect(assertLoopbackDatabaseUrl(url)).toBe(url);
  });

  it.each([
    undefined,
    '',
    'not a url',
    'postgres://u:p@localhost:5432/db',
    'postgres://u:p@ep-cool-123.us-east-2.aws.neon.tech/db',
    'postgres://u:p@ep-cool-123-pooler.us-east-2.aws.neon.tech/db?sslmode=require',
    'postgres://u:p@10.0.0.5/db',
    'postgres://u:p@127.0.0.2/db',
    'postgres://u:p@0.0.0.0/db',
    'postgres://u:p@127.0.0.1/db?host=db.example.com',
    'postgres://u:p@127.0.0.1/db?hostaddr=8.8.8.8',
    'http://127.0.0.1/db',
  ])('refuses %s', (url) => {
    expect(() => assertLoopbackDatabaseUrl(url)).toThrow();
  });

  it('never repeats the password in the error', () => {
    expect(() => assertLoopbackDatabaseUrl('postgres://u:hunter2@db.example.com/x')).toThrow(/^(?!.*hunter2)/s);
  });
});
