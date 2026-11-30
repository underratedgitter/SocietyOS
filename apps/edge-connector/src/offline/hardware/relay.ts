import { type Motion, ReleaseBlocked } from '../controller';
import type { RelayConfig } from './config';
import { writeCoil } from './modbus';

export const OUTPUT_TICK_MS = 25;

async function setState(config: RelayConfig, on: boolean): Promise<void> {
  if (config.type === 'MODBUS_TCP') return writeCoil(config, on);
  const response = await fetch(config.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on }),
    redirect: 'error', signal: AbortSignal.timeout(1500),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('HTTP relay did not acknowledge');
}

export class Relay {
  private pending = Promise.resolve();
  private held = false;
  private off = false;
  private closeAt?: number;
  private retryAfter = -Infinity;

  constructor(
    private readonly config: RelayConfig,
    readonly canClose: () => boolean,
    private readonly now: () => number,
    initializeOff: boolean,
  ) {
    if (initializeOff) this.closeAt = this.now();
  }

  command(command: Motion): Promise<void> {
    return this.serialize(async () => {
      if (command === 'HOLD_OPEN') {
        this.held = true;
        this.off = false;
        this.closeAt = undefined;
        await setState(this.config, true);
      } else if (command === 'RELEASE_HOLD') {
        if (!this.held && this.closeAt !== undefined) return;
        this.held = false;
        if (!this.off) await this.deactivate();
      } else if (!this.held) {
        this.off = false;
        try {
          await setState(this.config, true);
        } finally {
          // A missing reply can still mean the output was energized.
          this.closeAt = this.now() + this.config.pulseMs;
          this.retryAfter = -Infinity;
        }
      }
    });
  }

  tick(shuttingDown = false): Promise<void> {
    if (!shuttingDown && this.closeAt === undefined) return Promise.resolve();
    return this.serialize(async () => {
      if (this.closeAt === undefined ||
          (!shuttingDown && this.now() < Math.max(this.closeAt, this.retryAfter)) || !this.canClose()) return;
      try {
        await this.deactivate();
      } catch (error) {
        this.retryAfter = this.now() + 1_000;
        throw error;
      }
    });
  }

  private async deactivate(): Promise<void> {
    if (!this.canClose()) throw new ReleaseBlocked('relay close blocked by local input');
    await setState(this.config, false);
    this.off = true;
    this.closeAt = undefined;
  }

  private serialize(action: () => Promise<void>): Promise<void> {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }
}
