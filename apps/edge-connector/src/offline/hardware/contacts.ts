import type { Logger } from '../../log';
import type { ContactConfig } from './config';
import { readDiscreteInput } from './modbus';

export const INPUT_POLL_MS = 100;
const MAX_SAMPLE_AGE_MS = 1_000;

export class Contact {
  private raw?: boolean;
  private stable?: boolean;
  private since = -Infinity;
  private sampled = -Infinity;
  private failed = false;

  constructor(
    private readonly config: ContactConfig,
    private readonly now: () => number,
    private readonly log: Logger,
    private readonly name: string,
  ) {}

  async poll(): Promise<void> {
    try {
      const active = await readDiscreteInput(this.config) === this.config.activeHigh;
      if (this.failed) this.log.info('hardware input communications restored', { input: this.name });
      this.failed = false;
      const now = this.now();
      const available = this.available();
      if (!available) this.stable = undefined;
      if (!available || this.raw !== active) this.since = now;
      this.sampled = now;
      this.raw = active;
      if (now - this.since >= this.config.debounceMs) this.stable = active;
    } catch {
      if (!this.failed) this.log.warn('hardware input communications lost', { input: this.name });
      this.failed = true;
      this.raw = this.stable = undefined;
    }
  }

  available(): boolean {
    return this.raw !== undefined && this.now() - this.sampled <= MAX_SAMPLE_AGE_MS;
  }

  active(): boolean {
    return this.available() && this.stable === true;
  }

  clear(): boolean {
    return this.available() && this.raw === false && this.sampled - this.since >= this.config.debounceMs;
  }

  asserted(): boolean {
    return this.available() && this.raw === true;
  }
}
