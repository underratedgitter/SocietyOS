import { Logger } from '../log';
import { DIGEST, LocalPoint, OfflineConfig } from './config';
import { Decision, JournalEvent, OfflineJournal } from './journal';
import { CredentialKind, Snapshot, SnapshotStore, validCredentialHash } from './snapshot';

type CloudState = 'STARTING' | 'ONLINE' | 'OFFLINE';
export type Motion = 'OPEN' | 'HOLD_OPEN' | 'RELEASE_HOLD';
export type Actuator = (id: string, command: Motion) => Promise<void>;

export interface OfflineCloud {
  snapshot(): Promise<Snapshot>;
  replay(events: readonly JournalEvent[]): Promise<{ syncedCount: number; duplicateCount: number; rejectedSequences: number[] }>;
  health(meta: Record<string, unknown>): Promise<void>;
}

export class SnapshotRejected extends Error {}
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
  private lastHealthAt = -Infinity;
  private lastOutageMs?: number;
  private held: boolean;
  private heldDurably: boolean;
  private auditError = false;
  private readonly failedOutputs = new Set<string>();
  private readonly pendingMotions = new Map<string, Promise<void>>();
  private lastWall = Date.now();
  private readonly delivered = new Map<string, Motion>();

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
    if (this.elapsed() - (this.lastReachable ?? this.startedAt) >= this.config.outageMs) return 'OFFLINE';
    return this.lastReachable === undefined ? 'STARTING' : 'ONLINE';
  }

  private reachCloud(): void {
    if (this.state === 'OFFLINE') {
      this.lastOutageMs = this.elapsed() - (this.lastReachable ?? this.startedAt);
    }
    this.lastReachable = this.elapsed();
  }

  private async pull(): Promise<Snapshot> {
    try {
      const snapshot = await this.cloud.snapshot();
      this.reachCloud();
      return snapshot;
    } catch (error) {
      if (error instanceof SnapshotRejected) {
        this.reachCloud();
        this.snapshot = null;
        this.cache.save(null);
      }
      throw error;
    }
  }

  /** Run serially in the cloud poll loop. Egress and reader requests use a separate local listener. */
  async poll(): Promise<void> {
    let snapshot = await this.pull();
    const journal = this.journal;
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
      this.install(snapshot);
      journal.settle([...sequences].filter((id) => !rejected.has(id)), [...rejected]);
      if (rejected.size) this.log.error('cloud rejected offline events; retained locally', { count: rejected.size });
    } else {
      this.install(snapshot);
    }
    if (this.lastOutageMs !== undefined || this.elapsed() - this.lastHealthAt >= 60_000) {
      const outputFault = this.outputFault();
      await this.cloud.health({
        edgeState: this.state, ...journal?.counts(), lastOutageMs: this.lastOutageMs,
        cacheAgeMs: Date.now() - Date.parse(snapshot.serverTime), emergencyHeld: this.held,
        localAuditError: this.auditError, localOutputError: this.failedOutputs.size > 0 || outputFault,
      });
      this.lastHealthAt = this.elapsed();
      this.lastOutageMs = undefined;
    }
  }

  private install(snapshot: Snapshot): void {
    if (Math.abs(Date.now() - Date.parse(snapshot.serverTime)) > 60_000) {
      this.snapshot = null;
      this.cache.save(null);
      throw new Error('offline snapshot rejected: controller clock differs from cloud by over 60 seconds');
    }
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
    try {
      if (!this.journal) throw new Error('offline journal unavailable');
      decision = this.journal.record({
        ...decision, passId, accessPointId: id, credentialType: kind ?? 'EGRESS', timestamp: new Date(now).toISOString(),
      }, remaining);
    } catch {
      this.auditError = true;
      this.log.error('offline journal write failed', { accessPointId: id });
      if (!failSafe) return denied('OFFLINE_JOURNAL_UNAVAILABLE');
    }
    if (decision.decision === 'AUTHORIZED') await this.sendMotion(id, this.held && failSafe ? 'HOLD_OPEN' : 'OPEN');
    return decision;
  }

  async emergency(held: boolean): Promise<void> {
    if (!held && !this.canResetEmergency()) throw new Error('fire input must be clear to reset emergency hold');
    if (held) this.held = true;
    try {
      if (!this.journal) throw new Error('offline journal unavailable');
      if (this.heldDurably !== held) {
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
        this.failedOutputs.add(id);
        this.log.error('local gate output not acknowledged', { accessPointId: id, command });
      }
      throw new Error('local gate output not acknowledged');
    } finally {
      if (this.pendingMotions.get(id) === next) this.pendingMotions.delete(id);
    }
  }
}
