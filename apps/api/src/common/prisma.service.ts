import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { getEnv } from '../config';
import { getRlsContext, isRlsUuid, RlsContext } from './rls-context';

export interface RlsSettings {
  societyId: string;
  userId: string;
  bypass: 'on' | 'off';
}

/** Tables without tenant data; queries on them need no tenant context (docs/RLS.md). */
const GLOBAL_MODELS = new Set<string>(['User', 'Session', 'OidcIdentity', 'PushDeviceToken', 'IdempotencyRecord']);

const DELEGATES = new Map<PropertyKey, string>(
  Object.values(Prisma.ModelName).map((model) => [model.charAt(0).toLowerCase() + model.slice(1), model]),
);

const RAW_METHODS = new Set<PropertyKey>(['$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe']);

type Fn = (...args: unknown[]) => unknown;
type QueryFn = (...args: unknown[]) => Prisma.PrismaPromise<unknown>;
type TxCallback = (tx: Prisma.TransactionClient) => Promise<unknown>;

/** DATABASE_URL with an explicit pool size and wait; parameters already in the URL are kept. */
export function withPoolSettings(databaseUrl: string, connectionLimit: number, poolTimeoutSeconds: number): string {
  const url = new URL(databaseUrl);
  if (!url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', String(connectionLimit));
  if (!url.searchParams.has('pool_timeout')) url.searchParams.set('pool_timeout', String(poolTimeoutSeconds));
  return url.toString();
}

/** The values PrismaService writes with set_config, or null when there is no tenant and no bypass. */
export function rlsSettings(ctx: RlsContext | undefined): RlsSettings | null {
  const societyId = isRlsUuid(ctx?.societyId)
    ? ctx.societyId
    : (ctx?.memberSocietyIds ?? []).filter(isRlsUuid).join(',');
  if (!ctx || (!societyId && !ctx.bypassReason)) return null;
  return {
    societyId: ctx.bypassReason ? '' : societyId,
    userId: isRlsUuid(ctx.userId) ? ctx.userId : '',
    bypass: ctx.bypassReason ? 'on' : 'off',
  };
}

function setConfig(db: PrismaClient | Prisma.TransactionClient, s: RlsSettings): Prisma.PrismaPromise<number> {
  return db.$executeRaw`SELECT set_config('app.society_id', ${s.societyId}, true),
    set_config('app.user_id', ${s.userId}, true),
    set_config('app.bypass_rls', ${s.bypass}, true)`;
}

/**
 * PrismaClient that applies the AsyncLocalStorage tenant context (rls-context.ts) to
 * every query as transaction-local settings, so PostgreSQL RLS policies can enforce it:
 *
 * - a standalone model or raw query runs as `$transaction([set_config, query])`;
 * - a batch `$transaction([...])` gets set_config prepended;
 * - an interactive `$transaction(fn)` runs set_config as its first statement, so
 *   `pg_advisory_xact_lock` and every other statement in fn share the context.
 *
 * Everything else keeps PrismaClient semantics: `this.prisma.*` called inside a
 * transaction callback still runs outside that transaction, as before. Context is read
 * when the query is created. Without context, queries run unchanged, and RLS denies
 * them when the API connects as the non-owner role.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly warned = new Set<string>();

  constructor() {
    const env = getEnv();
    super({
      datasourceUrl: withPoolSettings(env.databaseUrl, env.databaseConnectionLimit, env.databasePoolTimeoutSeconds),
    });
    // `this` is the unwrapped client: closures below and methods bound to it run raw queries.
    const delegates = new Map<PropertyKey, object>();
    return new Proxy(this, {
      get: (target, prop, receiver) => {
        if (prop === '$transaction') return this.transaction.bind(this);
        const value: unknown = Reflect.get(target, prop, receiver);
        if (RAW_METHODS.has(prop) && typeof value === 'function') {
          return (...args: unknown[]) => this.scoped(null, (value as QueryFn).apply(target, args));
        }
        const model = DELEGATES.get(prop);
        if (model && value && typeof value === 'object') {
          let wrapped = delegates.get(prop);
          if (!wrapped) {
            wrapped = this.wrapDelegate(model, value);
            delegates.set(prop, wrapped);
          }
          return wrapped;
        }
        return typeof value === 'function' ? (value as Fn).bind(target) : value;
      },
    });
  }

  async onModuleInit() {
    await this.$connect();
    await this.reportRlsEnforcement();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  private wrapDelegate(model: string, delegate: object): object {
    return new Proxy(delegate, {
      get: (target, method, receiver) => {
        const member: unknown = Reflect.get(target, method, receiver);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => this.scoped(model, (member as QueryFn).apply(target, args));
      },
    });
  }

  /** Wraps a lazy PrismaPromise so awaiting it runs set_config and the query in one transaction. */
  private scoped<T>(model: string | null, query: Prisma.PrismaPromise<T>): Prisma.PrismaPromise<T> {
    const settings = rlsSettings(getRlsContext());
    if (!settings) {
      if (model && !GLOBAL_MODELS.has(model)) this.warnMissingContext(model);
      return query;
    }
    let result: Promise<T> | undefined;
    const run = (): Promise<T> => {
      result ??= super.$transaction([setConfig(this, settings), query]).then((rows) => rows[1] as T);
      return result;
    };
    return new Proxy(query, {
      get(target, prop) {
        if (prop === 'then') {
          return (ok?: (value: T) => unknown, fail?: (reason: unknown) => unknown) => run().then(ok, fail);
        }
        if (prop === 'catch') return (fail?: (reason: unknown) => unknown) => run().catch(fail);
        if (prop === 'finally') return (done?: () => void) => run().finally(done);
        // requestTransaction and the PrismaPromise tag pass through, so a scoped query
        // inside $transaction([...]) runs in that batch under the batch's own set_config.
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? (value as Fn).bind(target) : value;
      },
    });
  }

  private async transaction(
    arg: Prisma.PrismaPromise<unknown>[] | TxCallback,
    options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<unknown> {
    const settings = rlsSettings(getRlsContext());
    if (Array.isArray(arg)) {
      if (!settings) return super.$transaction(arg, options);
      const rows = await super.$transaction([setConfig(this, settings), ...arg], options);
      return rows.slice(1);
    }
    const callback: TxCallback = async (tx) => {
      if (settings) await setConfig(tx, settings);
      return arg(tx);
    };
    return super.$transaction(callback, options);
  }

  private warnMissingContext(model: string): void {
    if (this.warned.has(model)) return;
    this.warned.add(model);
    this.logger.warn(`RLS: ${model} query ran without tenant context; row-level security will deny it`);
  }

  /** Logs whether this connection is subject to RLS (non-owner, NOSUPERUSER, NOBYPASSRLS). */
  private async reportRlsEnforcement(): Promise<void> {
    try {
      const [role] = await super.$queryRaw<{ name: string; exempt: boolean; owner: boolean }[]>`SELECT current_user AS name, r.rolsuper OR r.rolbypassrls AS exempt,
          pg_has_role(current_user, c.relowner, 'USAGE') AS owner
        FROM pg_roles r, pg_class c
        WHERE r.rolname = current_user AND c.oid = to_regclass('"Society"')`;
      if (!role) return;
      if (role.exempt || role.owner) {
        this.logger.warn(
          `RLS: connected as "${role.name}", which owns the tables or bypasses RLS; tenant isolation is application-only. ` +
            'Connect DATABASE_URL as the non-owner app role (docs/RLS.md).',
        );
      } else {
        this.logger.log(`RLS: enforced for database role "${role.name}"`);
      }
    } catch (error) {
      this.logger.warn(`RLS: could not check database role: ${String(error)}`);
    }
  }
}
