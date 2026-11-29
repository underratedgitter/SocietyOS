import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { AppException } from '../common/app.exception';
import { randomToken, sha256 } from '../common/crypto.util';
import { getEnv } from '../config';

export const OIDC_TTL_SECONDS = 300;
export const OIDC_VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface LinkAuthorization {
  userId: string;
  sessionId: string;
  passwordBinding: string;
}

interface OidcTransaction {
  nonce: string;
  verifier: string;
  link?: LinkAuthorization;
}

@Injectable()
export class OidcTransactions implements OnModuleDestroy {
  private redis?: Redis;

  async start(link?: LinkAuthorization) {
    const browserKey = randomToken(32);
    const state = randomToken(32);
    const transaction = { nonce: randomToken(32), verifier: randomToken(32), link };
    const written = await this.run((redis) =>
      redis.set(this.key(browserKey, state), JSON.stringify(transaction), 'EX', OIDC_TTL_SECONDS, 'NX'));
    if (written !== 'OK') throw this.unavailable();
    return { browserKey, state, ...transaction };
  }

  async consume(browserKey: string | undefined, state: unknown): Promise<OidcTransaction> {
    if (browserKey && OIDC_VALUE_PATTERN.test(browserKey) && typeof state === 'string' && OIDC_VALUE_PATTERN.test(state)) {
      const value = await this.run((redis) => redis.getdel(this.key(browserKey, state)));
      if (value) return JSON.parse(value) as OidcTransaction;
    }
    throw AppException.unauthorized('OIDC_INVALID_STATE', 'Your sign-in attempt expired or was already used. Start again.');
  }

  onModuleDestroy() {
    this.redis?.disconnect();
  }

  private async run<T>(command: (redis: Redis) => Promise<T>): Promise<T> {
    try {
      if (!this.redis) {
        const url = getEnv().redisUrl;
        if (!url) throw this.unavailable();
        this.redis = new Redis(url, {
          lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
          connectTimeout: 2000, commandTimeout: 2000,
        });
        await this.redis.connect();
      }
      return await command(this.redis);
    } catch {
      throw this.unavailable();
    }
  }

  private key(browserKey: string, state: string): string {
    return `oidc:transaction:${sha256(browserKey + state)}`;
  }

  private unavailable() {
    return AppException.badGateway('OIDC_TRANSACTION_UNAVAILABLE', 'Single sign-on is temporarily unavailable.');
  }
}
