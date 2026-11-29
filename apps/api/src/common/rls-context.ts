import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { AppException } from './app.exception';

/**
 * Tenant context for PostgreSQL row-level security (docs/RLS.md).
 *
 * PrismaService reads this store and runs every query inside a transaction that first
 * calls `set_config('app.society_id' | 'app.user_id' | 'app.bypass_rls', ..., true)`.
 * With no store, or a store without a society and without a bypass, the policies
 * return no rows and reject writes.
 */
export interface RlsContext {
  societyId?: string;
  /** Read-only scope for a user-wide listing: the caller's active member societies. */
  memberSocietyIds?: readonly string[];
  userId?: string;
  /** Set only by runWithRlsBypass; names the audited bypass site. */
  bypassReason?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_RE = /^[A-Z][A-Z0-9_]{2,63}$/;

const storage = new AsyncLocalStorage<RlsContext>();

export function isRlsUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function getRlsContext(): RlsContext | undefined {
  return storage.getStore();
}

export function getRlsSocietyId(): string | undefined {
  return storage.getStore()?.societyId;
}

function sameSociety(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function crossTenant(): AppException {
  return AppException.forbidden('CROSS_TENANT_CONTEXT', 'This request is already scoped to another society');
}

/**
 * Binds the request's tenant once it is known (scope guards, AuthzService). A request
 * never switches society: a second, different society is refused rather than honoured.
 * Values that are not UUIDs are ignored, which leaves the request without a tenant
 * (deny by default) and lets the existing validation report the bad id.
 */
export function setRequestSocietyId(societyId: string): void {
  const store = storage.getStore();
  if (!store || !isRlsUuid(societyId)) return;
  if (store.societyId && !sameSociety(store.societyId, societyId)) throw crossTenant();
  store.societyId = societyId;
}

/** Records the authenticated user (`app.user_id`) for the rest of the request. */
export function setRequestUserId(userId: string): void {
  const store = storage.getStore();
  if (store && isRlsUuid(userId)) store.userId = userId;
}

/**
 * Runs fn scoped to one society, for work whose tenant comes from a device, a
 * webhook's invoice or a public URL rather than from a scope guard. Inside an
 * already-scoped request it must name the same society. It never inherits a bypass.
 */
export function runWithSociety<T>(societyId: string, fn: () => Promise<T>): Promise<T> {
  const current = storage.getStore();
  if (current?.societyId && isRlsUuid(societyId) && !sameSociety(current.societyId, societyId)) {
    return Promise.reject(crossTenant());
  }
  return storage.run(
    { societyId: isRlsUuid(societyId) ? societyId : undefined, userId: current?.userId },
    fn,
  );
}

/**
 * Runs a user-wide listing (passes or societies across every society the caller
 * belongs to) with `app.society_id` set to those societies. Policies let it read
 * their rows and write none, because writes need exactly one society in scope.
 * The ids must come from the caller's active memberships (AuthzService.memberSocietyIds).
 */
export function runWithMemberSocieties<T>(societyIds: readonly string[], fn: () => Promise<T>): Promise<T> {
  const current = storage.getStore();
  if (current?.societyId) return Promise.reject(crossTenant());
  return storage.run({ memberSocietyIds: societyIds.filter(isRlsUuid), userId: current?.userId }, fn);
}

/**
 * Explicit, audited RLS bypass (`app.bypass_rls = 'on'`) for the cross-tenant paths
 * listed in docs/RLS.md. The reason is an UPPER_SNAKE identifier that must appear in
 * that inventory (test/rls-inventory.spec.ts enforces it). The scope ends with fn and
 * carries no society, so tenant work inside it cannot pick up a stale tenant.
 *
 * Grep marker: `runWithRlsBypass(`
 */
export function runWithRlsBypass<T>(reason: string, fn: () => Promise<T>): Promise<T> {
  if (!REASON_RE.test(reason)) {
    return Promise.reject(new Error(`Invalid RLS bypass reason: ${reason}`));
  }
  return storage.run({ userId: storage.getStore()?.userId, bypassReason: reason }, fn);
}

/**
 * Method decorator form of runWithRlsBypass, for service entry points that are
 * cross-tenant as a whole (sign-in, session refresh). Grep marker: `@RlsBypass(`.
 */
export function RlsBypass(reason: string) {
  return <A extends unknown[], R>(
    _target: object,
    _key: string | symbol,
    descriptor: TypedPropertyDescriptor<(...args: A) => Promise<R>>,
  ): void => {
    const method = descriptor.value;
    if (!method) return;
    descriptor.value = function (this: unknown, ...args: A): Promise<R> {
      return runWithRlsBypass(reason, () => method.apply(this, args));
    };
  };
}

/** Gives each HTTP request its own empty context before guards run. */
@Injectable()
export class RlsContextMiddleware implements NestMiddleware {
  use(_req: Request, _res: Response, next: NextFunction): void {
    storage.run({}, next);
  }
}
