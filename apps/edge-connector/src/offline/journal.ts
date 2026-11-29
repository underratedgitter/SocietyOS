import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Decision {
  decision: 'AUTHORIZED' | 'DENIED';
  reasonCode: string;
}

export interface JournalEvent extends Decision {
  sequence: number;
  accessPointId: string;
  credentialType: string;
  timestamp: string;
  passId?: string;
}

type NewEvent = Omit<JournalEvent, 'sequence'>;

/** The SQLite transaction is the commit point for both the audit event and its pass reservation. */
export class OfflineJournal {
  private readonly db: DatabaseSync;

  constructor(file: string, deviceId: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS controller (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          device_id TEXT NOT NULL,
          egress_hold INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS event (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK (sequence <= 2147483647),
          payload TEXT NOT NULL,
          consumed_pass TEXT,
          rejected INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS event_pass ON event(consumed_pass);
      `);
      this.db.prepare('INSERT OR IGNORE INTO controller(id, device_id) VALUES (1, ?)').run(deviceId);
      if (this.db.prepare('SELECT device_id FROM controller WHERE id = 1').get()?.device_id !== deviceId) {
        throw new Error('offline journal belongs to another controller');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private append(event: NewEvent): void {
    this.db.prepare('INSERT INTO event(payload, consumed_pass) VALUES (?, ?)')
      .run(JSON.stringify(event), event.decision === 'AUTHORIZED' ? event.passId ?? null : null);
  }

  record(event: NewEvent, remainingUses?: number): Decision {
    return this.transaction(() => {
      if (remainingUses !== undefined && event.passId) {
        const reserved = this.db.prepare('SELECT COUNT(*) AS n FROM event WHERE consumed_pass = ?').get(event.passId);
        if (Number(reserved?.n) >= remainingUses) {
          event = { ...event, decision: 'DENIED', reasonCode: 'OFFLINE_USE_LIMIT' };
        }
      }
      this.append(event);
      return { decision: event.decision, reasonCode: event.reasonCode };
    });
  }

  emergencyHeld(): boolean {
    return this.db.prepare('SELECT egress_hold FROM controller WHERE id = 1').get()?.egress_hold === 1;
  }

  recordEmergency(held: boolean, events: readonly NewEvent[]): void {
    this.transaction(() => {
      this.db.prepare('UPDATE controller SET egress_hold = ? WHERE id = 1').run(Number(held));
      for (const event of events) this.append(event);
    });
  }

  pending(): JournalEvent[] {
    return this.db.prepare('SELECT sequence, payload FROM event WHERE rejected = 0 ORDER BY sequence LIMIT 50')
      .all().map((row) => ({
        ...JSON.parse(String(row.payload)) as NewEvent,
        sequence: Number(row.sequence),
      }));
  }

  counts(): { queued: number; rejected: number } {
    const row = this.db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(rejected), 0) AS rejected FROM event').get();
    const rejected = Number(row?.rejected);
    return { rejected, queued: Number(row?.total) - rejected };
  }

  settle(sequences: readonly number[], rejected: readonly number[]): void {
    this.transaction(() => {
      const remove = this.db.prepare('DELETE FROM event WHERE sequence = ?');
      const retain = this.db.prepare('UPDATE event SET rejected = 1 WHERE sequence = ?');
      for (const sequence of sequences) remove.run(sequence);
      for (const sequence of rejected) retain.run(sequence);
    });
  }

  close(): void { this.db.close(); }
}
