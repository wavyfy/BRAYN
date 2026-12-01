import { randomUUID } from 'node:crypto';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfiguration } from '../../config/configuration';
import { AuthGuard } from '../../common/auth/auth.guard';
import { AllExceptionsFilter } from '../../common/errors/all-exceptions.filter';
import { registerHttpLogging } from '../../common/logging/http-logging.hook';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseModule } from '../../database/database.module';
import { DatabaseService } from '../../database/database.service';
import { users } from '../../database/schema/users';
import { workspaceMembershipAuditLog } from '../../database/schema/workspace-membership-audit-log';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { workspaces } from '../../database/schema/workspaces';
import type { WorkspaceRole } from './dto/add-member.schema';
import { UserService } from './user.service';
import { WorkspaceController } from './workspace.controller';
import { WorkspaceService } from './workspace.service';
import { WorkspaceMembershipController } from './workspace-membership.controller';
import { WorkspaceMembershipGuard } from './workspace-membership.guard';
import { WORKSPACE_LOCK_WAIT_MS, WorkspaceMembershipService } from './workspace-membership.service';

// The bearer token IS the Clerk user id here; everything after token verification is the real path.
vi.mock('@clerk/backend', () => ({ verifyToken: vi.fn(async (token: string) => ({ sub: token })) }));


describe('Workspace ownership rules (HTTP, real guard and database)', { timeout: 90_000 }, () => {
  let app: NestFastifyApplication;
  let db: DatabaseService;
  const createdWorkspaces: string[] = [];
  const createdClerkIds: string[] = [];
  let previousClerkKey: string | undefined;

  beforeAll(async () => {
    previousClerkKey = process.env.CLERK_SECRET_KEY;
    process.env.CLERK_SECRET_KEY = 'test-secret';
    const ref = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [loadConfiguration] }), DatabaseModule],
      controllers: [WorkspaceController, WorkspaceMembershipController],
      providers: [
        UserService,
        WorkspaceService,
        WorkspaceMembershipService,
        WorkspaceMembershipGuard,
        StructuredLoggerService,
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    }).compile();
    db = ref.get(DatabaseService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires the real dev database.');
    app = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new AllExceptionsFilter(new StructuredLoggerService()));
    registerHttpLogging(app.getHttpAdapter().getInstance(), new StructuredLoggerService());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (createdWorkspaces.length) {
      await db.client.delete(workspaceMembershipAuditLog).where(inArray(workspaceMembershipAuditLog.workspaceId, createdWorkspaces));
      await db.client.delete(workspaceMemberships).where(inArray(workspaceMemberships.workspaceId, createdWorkspaces));
      await db.client.delete(workspaces).where(inArray(workspaces.id, createdWorkspaces));
    }
    if (createdClerkIds.length) await db.client.delete(users).where(inArray(users.clerkUserId, createdClerkIds));
    if (previousClerkKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = previousClerkKey;
    await app?.close();
  });

  type Person = { id: string; token: string };

  async function person(): Promise<Person> {
    const token = `user_own_${randomUUID()}`;
    createdClerkIds.push(token);
    const [row] = await db.client.insert(users).values({ clerkUserId: token }).returning();
    return { id: row.id, token };
  }

  /** A fresh workspace with one member per requested role, written directly so setup does not depend on the code under test. */
  async function workspaceWith<K extends string>(roles: Record<K, WorkspaceRole>) {
    const [ws] = await db.client.insert(workspaces).values({ name: `ownership ${randomUUID()}` }).returning();
    createdWorkspaces.push(ws.id);
    const people = {} as Record<K, Person>;
    for (const [name, role] of Object.entries(roles) as [K, WorkspaceRole][]) {
      people[name] = await person();
      await db.client.insert(workspaceMemberships).values({ workspaceId: ws.id, userId: people[name].id, role });
    }
    return { id: ws.id, ...people };
  }

  async function rolesOf(workspaceId: string): Promise<Record<string, string>> {
    const rows = await db.client.select().from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, workspaceId));
    return Object.fromEntries(rows.map((r) => [r.userId, r.role]));
  }
  const ownerCount = async (workspaceId: string) => Object.values(await rolesOf(workspaceId)).filter((r) => r === 'owner').length;

  const send = (method: 'POST' | 'PATCH' | 'DELETE', url: string, as: Person, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${as.token}` }, ...(payload && { payload }) });
  const members = (workspaceId: string) => `/workspaces/${workspaceId}/members`;
  const setRole = (ws: string, as: Person, target: Person, role: WorkspaceRole) => send('PATCH', `${members(ws)}/${target.id}`, as, { role });
  const remove = (ws: string, as: Person, target: Person) => send('DELETE', `${members(ws)}/${target.id}`, as);
  const add = (ws: string, as: Person, target: Person, role: WorkspaceRole) => send('POST', members(ws), as, { userId: target.id, role });
  const transfer = (ws: string, as: Person, target: Person) => send('POST', `${members(ws)}/${target.id}/ownership-transfer`, as);

  describe('an admin cannot change ownership', () => {
    it('cannot promote themselves to owner', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin' });
      const res = await setRole(ws.id, ws.admin, ws.admin, 'owner');
      expect(res.statusCode).toBe(403);
      expect((await rolesOf(ws.id))[ws.admin.id]).toBe('admin');
    });

    it('cannot make another member an owner, by role change or by adding one', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin', support: 'support' });
      const outsider = await person();
      expect((await setRole(ws.id, ws.admin, ws.support, 'owner')).statusCode).toBe(403);
      expect((await add(ws.id, ws.admin, outsider, 'owner')).statusCode).toBe(403);
      const roles = await rolesOf(ws.id);
      expect(roles[ws.support.id]).toBe('support');
      expect(roles[outsider.id]).toBeUndefined();
    });

    it('cannot demote or remove an owner, even when another owner remains', async () => {
      const ws = await workspaceWith({ first: 'owner', second: 'owner', admin: 'admin' });
      expect((await setRole(ws.id, ws.admin, ws.first, 'analyst')).statusCode).toBe(403);
      expect((await remove(ws.id, ws.admin, ws.second)).statusCode).toBe(403);
      expect(await ownerCount(ws.id)).toBe(2);
    });

    it('cannot demote or remove the sole owner', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin' });
      expect((await setRole(ws.id, ws.admin, ws.owner, 'admin')).statusCode).toBe(403);
      expect((await remove(ws.id, ws.admin, ws.owner)).statusCode).toBe(403);
      expect(await ownerCount(ws.id)).toBe(1);
    });

    it('cannot transfer ownership', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin' });
      expect((await transfer(ws.id, ws.admin, ws.admin)).statusCode).toBe(403);
      expect((await rolesOf(ws.id))[ws.owner.id]).toBe('owner');
    });
  });

  describe('permissions unrelated to ownership are unchanged', () => {
    it('an admin still adds, re-roles and removes non-owners, including other admins and themselves', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin', otherAdmin: 'admin', support: 'support' });
      const newcomer = await person();
      expect((await add(ws.id, ws.admin, newcomer, 'admin')).statusCode).toBe(201);
      expect((await setRole(ws.id, ws.admin, ws.support, 'marketing')).statusCode).toBe(200);
      expect((await setRole(ws.id, ws.admin, ws.otherAdmin, 'analyst')).statusCode).toBe(200);
      expect((await remove(ws.id, ws.admin, newcomer)).statusCode).toBe(204);
      expect((await setRole(ws.id, ws.admin, ws.admin, 'analyst')).statusCode).toBe(200);
    });

    it('roles below admin still cannot manage members', async () => {
      const ws = await workspaceWith({ owner: 'owner', marketing: 'marketing', support: 'support' });
      expect((await setRole(ws.id, ws.marketing, ws.support, 'analyst')).statusCode).toBe(403);
      expect((await remove(ws.id, ws.support, ws.marketing)).statusCode).toBe(403);
    });
  });

  describe('legitimate owner changes', () => {
    it('creating a workspace still makes the creator its owner', async () => {
      const creator = await person();
      const res = await send('POST', '/workspaces', creator, { name: `ownership created ${randomUUID()}` });
      expect(res.statusCode).toBe(201);
      createdWorkspaces.push(res.json().id);
      expect(await rolesOf(res.json().id)).toEqual({ [creator.id]: 'owner' });
    });

    it('an owner can add and promote co-owners, then demote and remove them', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin' });
      const coOwner = await person();
      expect((await add(ws.id, ws.owner, coOwner, 'owner')).statusCode).toBe(201);
      expect((await setRole(ws.id, ws.owner, ws.admin, 'owner')).statusCode).toBe(200);
      expect((await setRole(ws.id, ws.owner, ws.admin, 'admin')).statusCode).toBe(200);
      expect((await remove(ws.id, ws.owner, coOwner)).statusCode).toBe(204);
      expect(await ownerCount(ws.id)).toBe(1);
    });

    it('an owner can transfer ownership, and afterwards has only admin rights', async () => {
      const ws = await workspaceWith({ owner: 'owner', support: 'support' });
      expect((await transfer(ws.id, ws.owner, ws.support)).statusCode).toBe(201);
      expect(await rolesOf(ws.id)).toEqual({ [ws.owner.id]: 'admin', [ws.support.id]: 'owner' });
      expect((await setRole(ws.id, ws.owner, ws.owner, 'owner')).statusCode).toBe(403);
    });

    it('the last owner cannot demote or remove themselves', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin' });
      expect((await setRole(ws.id, ws.owner, ws.owner, 'admin')).statusCode).toBe(409);
      expect((await remove(ws.id, ws.owner, ws.owner)).statusCode).toBe(409);
      expect(await ownerCount(ws.id)).toBe(1);
    });
  });

  /**
   * Holds a workspace row on a connection of its own (outside the application pool) until released. Tests then wait
   * for the database to report who is blocked, so contention is observed rather than assumed from timing.
   */
  async function holdWorkspace(workspaceId: string) {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    await holder.query('begin');
    await holder.query('select 1 from workspaces where id = $1 for no key update', [workspaceId]);
    let held = true;
    return async () => {
      if (!held) return;
      held = false;
      await holder.query('commit');
      await holder.end();
    };
  }

  /** Resolves once `count` backends are blocked on the membership code's workspace lock statement. */
  async function waitForBlocked(count: number) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const result = await db.client.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0
          and query ilike '%from "workspaces"%for no key update%'`);
      if (result.rows[0]!.n >= count) return;
      if (Date.now() > deadline) throw new Error(`expected ${count} blocked lock requests`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const lockTimeoutSetting = async () => (await db.client.execute<{ v: string }>(sql`select current_setting('lock_timeout') as v`)).rows[0]!.v;
  /** The application pool: every connection back, nothing queued. */
  const pool = () => {
    const { totalCount, idleCount, waitingCount } = (db as unknown as { pool: { totalCount: number; idleCount: number; waitingCount: number } }).pool;
    return { busy: totalCount - idleCount, waiting: waitingCount };
  };
  const auditRows = (workspaceId: string) => db.client.select().from(workspaceMembershipAuditLog).where(eq(workspaceMembershipAuditLog.workspaceId, workspaceId));

  describe('bounded workspace lock wait', () => {
    it.each([
      ['add', (ws: string, p: Record<'owner' | 'other' | 'newcomer', Person>) => add(ws, p.owner, p.newcomer, 'support')],
      ['role change', (ws: string, p: Record<'owner' | 'other' | 'newcomer', Person>) => setRole(ws, p.owner, p.other, 'analyst')],
      ['removal', (ws: string, p: Record<'owner' | 'other' | 'newcomer', Person>) => remove(ws, p.owner, p.other)],
      ['ownership transfer', (ws: string, p: Record<'owner' | 'other' | 'newcomer', Person>) => transfer(ws, p.owner, p.other)],
    ] as const)('a held lock makes a %s answer a safe 503, change nothing, and succeed on retry', async (_label, request) => {
      const ws = await workspaceWith({ owner: 'owner', other: 'admin' });
      const people = { owner: ws.owner, other: ws.other, newcomer: await person() };
      const before = await rolesOf(ws.id);
      const settingBefore = await lockTimeoutSetting();
      const release = await holdWorkspace(ws.id);
      try {
        const startedAt = Date.now();
        const res = await request(ws.id, people);
        expect(res.statusCode).toBe(503);
        expect(res.json().error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'This data is temporarily busy. Please try again shortly.' });
        // Nothing about the database, the lock or any id reaches the caller.
        expect(res.body).not.toMatch(/lock|55P03|workspaces|select/i);
        expect(res.body).not.toContain(ws.id);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(WORKSPACE_LOCK_WAIT_MS - 200);
        expect(await rolesOf(ws.id)).toEqual(before);
        expect(await auditRows(ws.id)).toHaveLength(0);
        expect(pool()).toEqual({ busy: 0, waiting: 0 });
        expect(await lockTimeoutSetting()).toBe(settingBefore);
      } finally {
        await release();
      }
      expect([200, 201, 204]).toContain((await request(ws.id, people)).statusCode);
      expect(await rolesOf(ws.id)).not.toEqual(before);
    });

    it('a request that gets the lock before the limit succeeds', async () => {
      const ws = await workspaceWith({ owner: 'owner', other: 'support' });
      const release = await holdWorkspace(ws.id);
      try {
        const pending = setRole(ws.id, ws.owner, ws.other, 'analyst').then((res) => res.statusCode);
        await waitForBlocked(1);
        await release();
        expect(await pending).toBe(200);
      } finally {
        await release();
      }
      expect((await rolesOf(ws.id))[ws.other.id]).toBe('analyst');
    });

    it('more contended requests than the pool holds all time out and return every connection', async () => {
      const ws = await workspaceWith({ owner: 'owner', other: 'support' });
      const release = await holdWorkspace(ws.id);
      try {
        const statuses = await Promise.all(Array.from({ length: 14 }, () => setRole(ws.id, ws.owner, ws.other, 'analyst').then((res) => res.statusCode)));
        expect(new Set(statuses)).toEqual(new Set([503]));
        expect(pool()).toEqual({ busy: 0, waiting: 0 });
        // An unrelated workspace is served while this one is still locked.
        const unrelated = await workspaceWith({ owner: 'owner', other: 'support' });
        expect((await setRole(unrelated.id, unrelated.owner, unrelated.other, 'analyst')).statusCode).toBe(200);
      } finally {
        await release();
      }
      expect((await setRole(ws.id, ws.owner, ws.other, 'analyst')).statusCode).toBe(200);
    });

    it('bootstrap waits no longer than the limit either', async () => {
      const [ws] = await db.client.insert(workspaces).values({ name: `ownership ${randomUUID()}` }).returning();
      createdWorkspaces.push(ws.id);
      const creator = await person();
      const service = app.get(WorkspaceMembershipService);
      const release = await holdWorkspace(ws.id);
      try {
        await expect(service.addInitialOwner(ws.id, creator.id)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
        expect(await rolesOf(ws.id)).toEqual({});
        expect(pool()).toEqual({ busy: 0, waiting: 0 });
      } finally {
        await release();
      }
      await service.addInitialOwner(ws.id, creator.id);
      expect(await rolesOf(ws.id)).toEqual({ [creator.id]: 'owner' });
    });

    it('a failure between the two writes of a transfer rolls both back and releases the connection', async () => {
      const ws = await workspaceWith({ owner: 'owner', other: 'support' });
      const original = db.transaction.bind(db);
      let updates = 0;
      const spy = vi.spyOn(db, 'transaction').mockImplementationOnce((fn) =>
        original((tx) =>
          fn(
            new Proxy(tx, {
              get(target, property) {
                // The first update (demoting the owner) really runs; the second (promoting the target) fails.
                if (property === 'update' && ++updates === 2) throw new Error('injected failure');
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          ),
        ),
      );
      try {
        const res = await transfer(ws.id, ws.owner, ws.other);
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('injected');
      } finally {
        spy.mockRestore();
      }
      expect(updates).toBe(2);
      expect(await rolesOf(ws.id)).toEqual({ [ws.owner.id]: 'owner', [ws.other.id]: 'support' });
      expect(await auditRows(ws.id)).toHaveLength(0);
      expect(pool()).toEqual({ busy: 0, waiting: 0 });
      expect((await transfer(ws.id, ws.owner, ws.other)).statusCode).toBe(201);
    });
  });

  describe('audit role', () => {
    it('records the role the actor held under the lock when it changed after the guard check', async () => {
      const ws = await workspaceWith({ owner: 'owner', actor: 'owner', other: 'support' });
      const release = await holdWorkspace(ws.id);
      try {
        const pending = setRole(ws.id, ws.actor, ws.other, 'analyst').then((res) => res.statusCode);
        await waitForBlocked(1); // past the guard, which saw an owner
        await db.client
          .update(workspaceMemberships)
          .set({ role: 'admin' })
          .where(and(eq(workspaceMemberships.workspaceId, ws.id), eq(workspaceMemberships.userId, ws.actor.id)));
        await release();
        expect(await pending).toBe(200);
      } finally {
        await release();
      }
      expect(await auditRows(ws.id)).toMatchObject([{ action: 'role_changed', actorUserId: ws.actor.id, actorRole: 'admin' }]);
    });
  });

  describe('concurrent transitions', () => {
    /**
     * Holds the workspace row until the database reports both requests blocked on it — both have then passed the
     * guard with the roles they have *now* — and releases it. Returns the status codes and whether either request
     * finished while the row was held.
     */
    async function race(workspaceId: string, first: () => ReturnType<typeof send>, second: () => ReturnType<typeof send>) {
      const release = await holdWorkspace(workspaceId);
      try {
        let finished = 0;
        const pending = Promise.all(
          [first, second].map(async (request) => {
            const res = await request();
            finished += 1;
            return res.statusCode;
          }),
        );
        await waitForBlocked(2);
        const finishedWhileHeld = finished;
        await release();
        return { statuses: (await pending).sort(), finishedWhileHeld };
      } finally {
        await release();
      }
    }

    it('two owners removing each other: exactly one succeeds and one owner remains', async () => {
      const ws = await workspaceWith({ a: 'owner', b: 'owner' });
      const result = await race(ws.id, () => remove(ws.id, ws.a, ws.b), () => remove(ws.id, ws.b, ws.a));
      expect(await ownerCount(ws.id)).toBe(1);
      expect(result.statuses).toEqual([204, 403]);
    });

    it('two owners demoting themselves: exactly one succeeds and one owner remains', async () => {
      const ws = await workspaceWith({ a: 'owner', b: 'owner' });
      const result = await race(ws.id, () => setRole(ws.id, ws.a, ws.a, 'admin'), () => setRole(ws.id, ws.b, ws.b, 'admin'));
      expect(await ownerCount(ws.id)).toBe(1);
      expect(result.statuses).toEqual([200, 409]);
    });

    it('two owners removing themselves: exactly one succeeds and one owner remains', async () => {
      const ws = await workspaceWith({ a: 'owner', b: 'owner' });
      const result = await race(ws.id, () => remove(ws.id, ws.a, ws.a), () => remove(ws.id, ws.b, ws.b));
      expect(await ownerCount(ws.id)).toBe(1);
      expect(result.statuses).toEqual([204, 409]);
    });

    it('one owner transferring twice at once cannot create two owners', async () => {
      const ws = await workspaceWith({ owner: 'owner', x: 'admin', y: 'admin' });
      const result = await race(ws.id, () => transfer(ws.id, ws.owner, ws.x), () => transfer(ws.id, ws.owner, ws.y));
      expect(await ownerCount(ws.id)).toBe(1);
      expect(result.statuses).toEqual([201, 403]);
    });

    it('a transfer racing the new owner being removed never leaves the workspace without an owner', async () => {
      const ws = await workspaceWith({ owner: 'owner', admin: 'admin', target: 'support' });
      const result = await race(ws.id, () => transfer(ws.id, ws.owner, ws.target), () => remove(ws.id, ws.admin, ws.target));
      expect(await ownerCount(ws.id)).toBe(1);
      // Either order is valid: removal first (204, transfer 404) or transfer first (201, admin may not remove an owner).
      expect([[204, 404], [201, 403]]).toContainEqual(result.statuses);
    });

    it('requests wait for the workspace lock rather than deciding on stale roles', async () => {
      const ws = await workspaceWith({ a: 'owner', b: 'owner' });
      const result = await race(ws.id, () => setRole(ws.id, ws.a, ws.b, 'admin'), () => setRole(ws.id, ws.b, ws.a, 'admin'));
      expect(result.finishedWhileHeld).toBe(0);
      expect(result.statuses).toEqual([200, 403]);
      expect(await ownerCount(ws.id)).toBe(1);
    });
  });
});
