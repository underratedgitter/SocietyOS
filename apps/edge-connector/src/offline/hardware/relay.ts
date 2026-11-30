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

/** Lets an unattended entry relay be released when its obstruction sensor cannot be read. */
export interface Unattended {
  obstructionLost(): boolean;
  fireBlocks(): boolean;
  onForced(): void;
}

export class Relay {
  private pending = Promise.resolve();
  private held = false;
  private off = false;
  private closeAt?: number;
  private retryAfter = -Infinity;
  // Since when the output is energized without an emergency hold; undefined once off or held.
  private energizedAt?: number;
  // Since when the obstruction input has been continuously unavailable while energized.
  private lostSince?: number;
  private forced = false;
  private reported = false;

  constructor(
    private readonly config: RelayConfig,
    readonly canClose: () => boolean,
    private readonly now: () => number,
    initializeOff: boolean,
    private readonly unattended?: Unattended,
  ) {
    if (initializeOff) this.closeAt = this.energizedAt = this.now();
  }

  /** True after a forced release until the sensor is readable again and the fault has been reported. */
  faulted(): boolean {
    if (!this.forced) return false;
    if (this.reported && !this.unattended?.obstructionLost()) {
      this.forced = false;
      return false;
    }
    this.reported = true;
    return true;
  }

  command(command: Motion): Promise<void> {
    return this.serialize(async () => {
      if (command === 'HOLD_OPEN') {
        this.held = true;
        this.off = false;
        this.closeAt = this.energizedAt = undefined;
        await setState(this.config, true);
      } else if (command === 'RELEASE_HOLD') {
        if (!this.held && this.closeAt !== undefined) return;
        const wasHeld = this.held;
        this.held = false;
        if (!this.off) {
          this.energizedAt = wasHeld ? this.now() : this.energizedAt ?? this.now();
          await this.deactivate();
        }
      } else if (!this.held) {
        this.off = false;
        this.energizedAt ??= this.now();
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
    if (!shuttingDown && this.closeAt === undefined && this.energizedAt === undefined) return Promise.resolve();
    return this.serialize(async () => {
      if (!shuttingDown && await this.releaseUnattended()) return;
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
    this.closeAt = this.energizedAt = undefined;
  }

  // Only an entry whose obstruction input has been unreadable for maxEnergizedMs while energized:
  // an obstruction asserted until the sensor dropped out may still mean someone is in the gate.
  // Never while held or while a fire input blocks closing.
  private async releaseUnattended(): Promise<boolean> {
    const { unattended } = this;
    if (!unattended) return false;
    const now = this.now();
    if (!unattended.obstructionLost()) this.lostSince = undefined;
    else this.lostSince ??= now;
    if (this.held || this.energizedAt === undefined || this.lostSince === undefined || now < this.retryAfter ||
        now - Math.max(this.energizedAt, this.lostSince) < this.config.maxEnergizedMs || unattended.fireBlocks()) {
      return false;
    }
    try {
      await setState(this.config, false);
    } catch (error) {
      this.retryAfter = now + 1_000;
      throw error;
    }
    this.off = true;
    this.closeAt = this.energizedAt = undefined;
    this.forced = true;
    this.reported = false;
    unattended.onForced();
    return true;
  }

  private serialize(action: () => Promise<void>): Promise<void> {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }
}
