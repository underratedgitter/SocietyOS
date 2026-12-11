import { Logger } from '../log';
import { DIGEST, LocalPoint, OfflineConfig } from './config';
import { Decision, JournalEvent, OfflineJournal, OutputResult } from './journal';
import { CredentialKind, Snapshot, SnapshotStore, validCredentialHash } from './snapshot';

type CloudState = 'STARTING' | 'ONLINE' | 'OFFLINE';
export type Motion = 'OPEN' | 'HOLD_OPEN' | 'RELEASE_HOLD';
export type Actuator = (id: string, command: Motion) => Promise<void>;
type CloudSnapshot = Snapshot & { mqttConnected: boolean };

export interface OfflineCloud {
  snapshot(): Promise<CloudSnapshot>;
  replay(events: readonly JournalEvent[]): Promise<{ syncedCount: number; duplicateCount: number; rejectedSequences: number[] }>;
  health(meta: Record<string, unknown>): Promise<void>;
}

export class SnapshotRejected extends Error {}
/** The actuator definitively did not act (connection refused or an explicit non-2xx reply). Timeouts and other errors are not. */
export class ActuatorRefused extends Error {}
/** A close or release that local safety inputs (fire, obstruction) refused. It is not an output fault. */
export class ReleaseBlocked extends Error {}

const denied = (reasonCode: string): Decision => ({ decision: 'DENIED', reasonCode });
const allowed = (reasonCode: string): Decision => ({ decision: 'AUTHORIZED', reasonCode });

export class OfflineController {
  private snapshot: Snapshot | null = null;
  private readonly points: Map<string, LocalPoint>;
  private readonly emergencyPoints: Set<string>;
  private readonly startedAt: number;
  private lastReachable?: number;
  private mqttOutageAt?: number;
  private lastHealthAt = -Infinity;
  private lastHealthState?: CloudState;
  private lastHealthClockError = false;
  private lastOutageMs?: number;
  private held: boolean;
  private heldDurably: boolean;
  private auditError = false;
  private outputError = false;
  private clockError = false;
  private readonly failedOutputs = new Set<string>();
  private readonly pendingMotions = new Map<string, Promise<void>>();
  private lastWall = Date.now();
  private readonly delivered = new Map<string, Motion>();
  private readonly unfinished = new Map<number, OutputResult>();

  constructor(
    private readonly config: OfflineConfig,
    private readonly cloud: OfflineCloud,
    private readonly cache: SnapshotStore,
    private readonly journal: OfflineJournal | null,
    private readonly actuate: Actuator,
    private readonly log: Logger,
    private readonly elapsed = () => performance.now(),
    private readonly canResetEmergency = () => true,
    private readonly outputFault = () => false,
  ) {
    this.points = new Map(config.points.map((point) => [point.id, point]));
    this.emergencyPoints = new Set(config.points
      .filter((point) => point.direction === 'EXIT' || point.releaseOnFireAlarm === true)
      .map(({ id }) => id));
    this.startedAt = elapsed();
    if (config.maxCacheAgeMs > 72 * 3_600_000) {
      log.warn('offline cache can admit stale credentials for more than 72 hours');
    }
    this.held = this.heldDurably = journal?.emergencyHeld() ?? true;
    this.auditError = !journal;
    try { this.snapshot = cache.load(); } catch { log.warn('offline snapshot failed integrity validation'); }
  }

  get state(): CloudState {
    if (this.mqttOutageAt !== undefined || this.elapsed() - (this.lastReachable ?? this.startedAt) >= this.config.outageMs) return 'OFFLINE';
    return this.lastReachable === undefined ? 'STARTING' : 'ONLINE';
  }

  private reachCloud(): void {
    const now = this.elapsed();
    const outageMs = now - (this.lastReachable ?? this.startedAt);
    if (outageMs >= this.config.outageMs) {
      this.lastOutageMs = Math.max(this.lastOutageMs ?? 0, outageMs);
    }
    this.lastReachable = now;
  }

  private async pull(): Promise<CloudSnapshot> {
    let snapshot: CloudSnapshot;
    try {
      snapshot = await this.cloud.snapshot();
    } catch (error) {
      if (error instanceof SnapshotRejected) {
        this.reachCloud();
        this.snapshot = null;
        this.cache.save(null);
      }
      throw error;
    }
    this.reachCloud();
    if (!snapshot.mqttConnected) this.mqttOutageAt ??= this.elapsed();
    return snapshot;
  }

  /** Run serially in the cloud poll loop. Egress and reader requests use a separate local listener. */
  async poll(): Promise<void> {
    let snapshot = await this.pull();
    const journal = this.journal;
    let skewed = false;
    try {
      skewed = this.clockSkewed(snapshot);
      if (journal) for (const [sequence, result] of this.unfinished) this.finishOutput(journal, sequence, result, 'unknown');
      const batch = journal?.pending() ?? [];
      if (journal && batch.length > 0) {
        const receipt = await this.cloud.replay(batch);
        const sequences = new Set(batch.map((event) => event.sequence));
        const rejected = new Set(receipt.rejectedSequences);
        if (rejected.size !== receipt.rejectedSequences.length || [...rejected].some((id) => !sequences.has(id)) ||
            receipt.syncedCount + receipt.duplicateCount + rejected.size !== batch.length) {
          throw new Error('invalid offline replay receipt');
        }
        // Keep reservations until the cloud snapshot that includes their use counts is safely on disk.
        snapshot = await this.pull();
        skewed = this.clockSkewed(snapshot);
        if (!skewed) this.install(snapshot);
        journal.settle([...sequences].filter((id) => !rejected.has(id)), [...rejected]);
        if (rejected.size) this.log.error('cloud rejected offline events; retained locally', { count: rejected.size });
      } else if (!skewed) {
        this.install(snapshot);
      }
      if (snapshot.mqttConnected && this.mqttOutageAt !== undefined && !journal?.counts().queued) {
        this.lastOutageMs = Math.max(this.lastOutageMs ?? 0, this.elapsed() - this.mqttOutageAt);
        this.mqttOutageAt = undefined;
      }
      if (skewed) throw new Error('offline snapshot rejected: controller clock differs from cloud by over 60 seconds');
    } finally {
      await this.reportHealth(snapshot.serverTime);
    }
  }

  /** A skewed clock disables cached admission but must not block replay, so the caller raises the error afterwards. */
  private clockSkewed(snapshot: Snapshot): boolean {
    if (Math.abs(Date.now() - Date.parse(snapshot.serverTime)) <= 60_000) return false;
    this.clockError = true;
    this.snapshot = null;
    this.cache.save(null);
    return true;
  }

  private async reportHealth(serverTime: string): Promise<void> {
    const edgeState = this.state;
    if (this.lastOutageMs === undefined && this.lastHealthState === edgeState &&
        (!this.clockError || this.lastHealthClockError) && this.elapsed() - this.lastHealthAt < 60_000) return;
    let counts: ReturnType<OfflineJournal['counts']> | undefined;
    try {
      counts = this.journal?.counts();
    } catch {
      this.auditError = true;
      this.log.error('offline journal counts unavailable');
    }
    const { auditError, outputError, clockError } = this;
    const outputFault = this.outputFault();
    this.auditError = this.outputError = this.clockError = false;
    try {
      await this.cloud.health({
        edgeState, ...counts, lastOutageMs: this.lastOutageMs,
        cacheAgeMs: Date.now() - Date.parse(serverTime), emergencyHeld: this.held,
        localAuditError: !this.journal || auditError, localOutputError: outputError || this.failedOutputs.size > 0 || outputFault, clockError,
      });
    } catch (error) {
      this.auditError ||= auditError;
      this.outputError ||= outputError;
      this.clockError ||= clockError;
      throw error;
    }
    this.lastHealthAt = this.elapsed();
    this.lastHealthState = edgeState;
    this.lastHealthClockError = clockError;
    this.lastOutageMs = undefined;
  }

  private install(snapshot: Snapshot): void {
    // Refresh only from a complete snapshot; no merge means deleted or revoked credentials disappear.
    this.cache.save(snapshot);
    this.snapshot = snapshot;
    this.lastWall = Date.now();
  }

  async verify(id: string, kind?: CredentialKind, hash?: string): Promise<Decision> {
    const point = this.points.get(id);
    if (!point) return denied('OFFLINE_UNKNOWN_POINT');
    if ((kind !== undefined && !validCredentialHash(kind, hash)) || (kind === undefined && hash !== undefined)) {
      return denied('OFFLINE_INVALID_CREDENTIAL');
    }
    const failSafe = point.direction === 'EXIT' && (point.mode === 'FAIL_SAFE' || this.held);
    if (!failSafe && this.state !== 'OFFLINE') return denied('USE_CLOUD');
    const now = Date.now();
    const clockWentBack = now < this.lastWall;
    if (clockWentBack) this.clockError = true;
    this.lastWall = Math.max(this.lastWall, now);
    let decision: Decision;
    let passId: string | undefined;
    let remaining: number | undefined;
    if (failSafe) {
      decision = allowed(this.held ? 'EMERGENCY_EGRESS' : 'OFFLINE_FAIL_SAFE_EXIT');
    } else if (hash && DIGEST.test(hash) && point.emergencyHashes.includes(hash)) {
      decision = allowed('OFFLINE_EMERGENCY_LIST');
    } else {
      const snapshot = this.snapshot;
      const age = snapshot ? now - Date.parse(snapshot.serverTime) : Infinity;
      if (age < 0) this.clockError = true;
      if (!snapshot || clockWentBack || age < 0 || age >= this.config.maxCacheAgeMs) {
        decision = denied('OFFLINE_STALE_CACHE');
      } else if (!snapshot.accessPoints.some((ap) => ap.id === id)) {
        decision = denied('OFFLINE_UNASSIGNED_POINT');
      } else {
        const matches = snapshot.credentials.filter((c) => c.kind === kind && c.credentialHash === hash);
        const candidates = matches.filter((c) => c.kind === 'BIOMETRIC' || c.accessPointIds.includes(id));
        const [credential] = candidates;
        if (!credential || candidates.length !== 1) {
          decision = denied(candidates.length > 1 ? 'OFFLINE_AMBIGUOUS_CREDENTIAL' : 'OFFLINE_UNKNOWN_CREDENTIAL');
        } else {
          if (credential.kind !== 'BIOMETRIC') passId = credential.passId;
          if (now < credential.validFrom || now > credential.validUntil) {
            decision = denied(now < credential.validFrom ? 'OFFLINE_NOT_YET_VALID' : 'OFFLINE_EXPIRED');
          } else {
            decision = allowed(credential.kind === 'BIOMETRIC' ? 'OFFLINE_RESIDENT' : 'OFFLINE_VISITOR');
            if (passId) remaining = credential.maxUses - credential.usedCount;
          }
        }
      }
    }
    const journal = this.journal;
    let outputSequence: number | undefined;
    try {
      if (!journal) throw new Error('offline journal unavailable');
      ({ decision, outputSequence } = journal.record({
        ...decision, passId, accessPointId: id, credentialType: kind ?? 'EGRESS', timestamp: new Date(now).toISOString(),
      }, remaining, decision.reasonCode !== 'EMERGENCY_EGRESS'));
    } catch {
      this.auditError = true;
      this.log.error('offline journal write failed', { accessPointId: id });
      if (!failSafe) return denied('OFFLINE_JOURNAL_UNAVAILABLE');
    }
    if (decision.decision === 'AUTHORIZED') {
      let result: OutputResult = 'UNCONFIRMED';
      try {
        await this.sendMotion(id, this.held && failSafe ? 'HOLD_OPEN' : 'OPEN');
        result = 'ACKNOWLEDGED';
      } catch (error) {
        if (error instanceof Error && error.cause instanceof ActuatorRefused) result = 'REFUSED';
        throw error;
      } finally {
        if (journal && outputSequence !== undefined) this.finishOutput(journal, outputSequence, result, id);
      }
    }
    return decision;
  }

  private finishOutput(journal: OfflineJournal, sequence: number, result: OutputResult, accessPointId: string): void {
    try {
      journal.finishOutput(sequence, result);
      this.unfinished.delete(sequence);
    } catch {
      // The row stays held out of replay until a later poll can save the result.
      this.unfinished.set(sequence, result);
      this.auditError = true;
      this.log.error('offline output result could not be saved', { accessPointId });
    }
  }

  async emergency(held: boolean): Promise<void> {
    if (!held && !this.canResetEmergency()) throw new Error('fire input must be clear to reset emergency hold');
    if (held) this.held = true;
    try {
      if (!this.journal) throw new Error('offline journal unavailable');
      if (this.heldDurably !== held || this.held !== held) {
        const timestamp = new Date().toISOString();
        this.journal.recordEmergency(held, [...this.emergencyPoints].map((id) => ({
          ...allowed(held ? 'EMERGENCY_OVERRIDE' : 'EMERGENCY_RESET'),
          accessPointId: id, credentialType: 'MANUAL_EMERGENCY', timestamp,
        })));
        this.held = this.heldDurably = held;
      }
    } catch {
      this.auditError = true;
      this.log.error('emergency journal write failed', { requestedHold: held });
      if (!held) throw new Error('emergency reset could not be saved');
    }
    await this.restoreEgress();
  }

  async restoreEgress(canRelease: (id: string) => boolean = () => true): Promise<void> {
    const command = this.held ? 'HOLD_OPEN' : 'RELEASE_HOLD';
    const targets = [...this.emergencyPoints].filter((id) => this.held ||
      (canRelease(id) && (this.delivered.get(id) !== command || this.pendingMotions.has(id))));
    const outcomes = await Promise.allSettled(targets.map((id) => this.sendMotion(id, command)));
    if (outcomes.some((result) => result.status === 'rejected')) throw new Error('local emergency output failed');
  }

  private async sendMotion(id: string, command: Motion): Promise<void> {
    const last = this.pendingMotions.get(id);
    const next = (last ?? Promise.resolve()).catch(() => {}).then(async () => {
      // An emergency signal takes priority over a queued ordinary opening or reset.
      const effective = this.held && this.emergencyPoints.has(id) ? 'HOLD_OPEN' : command;
      await this.actuate(id, effective);
      if (effective !== 'OPEN') this.delivered.set(id, effective);
    });
    this.pendingMotions.set(id, next);
    try {
      await next;
      this.failedOutputs.delete(id);
    } catch (error) {
      if (command !== 'OPEN') this.delivered.delete(id);
      if (error instanceof ReleaseBlocked) {
        this.log.warn('local gate release blocked by a safety input', { accessPointId: id, command });
      } else {
        this.outputError = true;
        this.failedOutputs.add(id);
        this.log.error('local gate output not acknowledged', { accessPointId: id, command });
      }
      throw new Error('local gate output not acknowledged', { cause: error });
    } finally {
      if (this.pendingMotions.get(id) === next) this.pendingMotions.delete(id);
    }
  }
}
