import type { Source } from '../../ingest';
import type { Logger } from '../../log';
import type { OfflineConfig } from '../config';
import { type Actuator, ReleaseBlocked } from '../controller';
import { Contact, INPUT_POLL_MS } from './contacts';
import { OUTPUT_TICK_MS, Relay, type Unattended } from './relay';

type LocalInput = {
  emergency: (held: boolean) => Promise<unknown>;
  verify: (id: string) => Promise<unknown>;
};

export function createHardwareIo(config: OfflineConfig, fallback: Actuator, log: Logger, now = () => performance.now()) {
  const fireConfig = config.fireInput;
  const fire = fireConfig && new Contact(fireConfig, now, log, 'fire alarm');
  const fireBlocksClose = () => fire !== undefined &&
    (fire.asserted() || fire.active() || (fireConfig?.failSafeOnLoss === true && !fire.available()));
  let notifiedFire = false;

  const relays = new Map<string, Relay>();
  const obstructions: Contact[] = [];
  const exits: { id: string; contact: Contact; requested: boolean }[] = [];
  for (const point of config.points) {
    const { id, relay, obstructionInput, requestToExit } = point;
    const obstruction = obstructionInput && new Contact(obstructionInput, now, log, `obstruction ${id}`);
    if (obstruction) obstructions.push(obstruction);
    if (requestToExit) {
      exits.push({ id, contact: new Contact(requestToExit, now, log, `request to exit ${id}`), requested: false });
    }
    if (relay) {
      const emergencyTarget = point.direction === 'EXIT' || point.releaseOnFireAlarm === true;
      const unattended: Unattended | undefined = obstruction && point.direction === 'ENTRY' ? {
        obstructionLost: () => !obstruction.available(),
        fireBlocks: () => emergencyTarget && fireBlocksClose(),
        onForced: () => log.error('entry relay released after maxEnergizedMs with the obstruction input unavailable', { accessPointId: id }),
      } : undefined;
      relays.set(id, new Relay(relay, () =>
        (!emergencyTarget || !fireBlocksClose()) && (!obstruction || obstruction.clear()), now, !emergencyTarget, unattended));
    }
  }

  const actuate: Actuator = (id, command) => {
    const relay = relays.get(id);
    if (relay) return relay.command(command);
    if (command === 'RELEASE_HOLD' && fireBlocksClose()) return Promise.reject(new ReleaseBlocked('release blocked by fire input'));
    return fallback(id, command);
  };

  async function pollFire(input: LocalInput): Promise<void> {
    if (!fire || !fireConfig) return;
    await fire.poll();
    const alarm = fire.active() || (fireConfig.failSafeOnLoss && !fire.available());
    if (fire.clear()) notifiedFire = false;
    if (!alarm || notifiedFire) return;
    // The controller latches the hold before it actuates, so a failed output is retried by
    // restoreEgress. Latching here keeps one alarm from re-running every poll.
    notifiedFire = true;
    try {
      await input.emergency(true);
    } catch {
      log.error('fire input hold was not fully acknowledged; restoreEgress will retry');
    }
  }

  async function pollObstructions(): Promise<void> {
    await Promise.all(obstructions.map((contact) => contact.poll()));
  }

  async function pollExitRequests(input: LocalInput): Promise<void> {
    await Promise.all(exits.map(async (exit) => {
      await exit.contact.poll();
      if (exit.contact.clear()) exit.requested = false;
      if (!exit.contact.active() || exit.requested) return;
      exit.requested = true;
      try { await input.verify(exit.id); }
      catch { log.error('request-to-exit output failed', { accessPointId: exit.id }); }
    }));
  }

  async function tickRelay(id: string, relay: Relay, shuttingDown = false): Promise<void> {
    try { await relay.tick(shuttingDown); }
    catch { log.error('hardware relay close not acknowledged', { accessPointId: id }); }
  }

  async function tickOutputs(shuttingDown = false): Promise<void> {
    await Promise.all(Array.from(relays, ([id, relay]) => tickRelay(id, relay, shuttingDown)));
  }

  return {
    actuate, tickOutputs,
    outputFault: () => Array.from(relays.values()).some((relay) => relay.faulted()),
    canResetEmergency: () => fire === undefined || fire.clear(),
    canRelease: (id: string) => relays.get(id)?.canClose() ?? !fireBlocksClose(),
    sources(controller: LocalInput): Source[] {
      const sources: Source[] = [];
      const add = (name: string, periodMs: number, tick: Source['tick']) => {
        sources.push({ name, pollIntervalSec: periodMs / 1000, tick, close: async () => {} });
      };
      if (fire) add('offline-fire-input', INPUT_POLL_MS, () => pollFire(controller));
      if (obstructions.length) add('offline-obstruction-input', INPUT_POLL_MS, pollObstructions);
      if (exits.length) add('offline-exit-input', INPUT_POLL_MS, () => pollExitRequests(controller));
      // One loop per relay, so a hung relay cannot delay another relay's pulse close.
      for (const [id, relay] of relays) add(`offline-hardware-output-${id}`, OUTPUT_TICK_MS, () => tickRelay(id, relay));
      return sources;
    },
  };
}
