import * as path from 'path';
import { BioStar2Api, BioStar2Source } from './biostar2';
import { CloudClient } from './cloud';
import { AppConfig, SourceConfig, loadConfig } from './config';
import { createSqlClient } from './db';
import { createFetchClient, createNodeHttpClient } from './http';
import { Source } from './ingest';
import { createLogger, errorMessage } from './log';
import { runSources } from './runner';
import { SqlSource } from './sql-source';
import { FileStateStore } from './state';
import { ConfigError } from './types';
import { OfflineController } from './offline/controller';
import { OfflineJournal } from './offline/journal';
import { createHardwareIo } from './offline/hardware/io';
import { SnapshotStore } from './offline/snapshot';
import { loopbackActuator, offlineCloud, startLocalInput } from './offline/transport';

// Same loader semantics as device-simulator: real env vars win over .env values.
try {
  process.loadEnvFile();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

const log = createLogger('edge-connector');

function secretsOf(config: AppConfig): string[] {
  const out: string[] = config.offline ? [config.offline.deviceToken, config.offline.localSecret] : [];
  for (const s of config.sources) {
    out.push(s.deviceToken);
    if (s.type === 'sql') out.push(s.connectionString);
    else out.push(s.loginId, s.password);
  }
  return out;
}

function buildSource(cfg: SourceConfig, config: AppConfig): Source {
  const cloud = new CloudClient(createFetchClient(config.cloud.requestTimeoutMs), config.cloud.baseUrl, cfg.deviceToken);
  const state = new FileStateStore(path.join(config.stateDir, `${cfg.name}.state.json`));
  const sourceLog = createLogger(cfg.name);
  if (cfg.type === 'sql') return new SqlSource(cfg, createSqlClient(cfg), cloud, state, sourceLog);
  const api = new BioStar2Api(createNodeHttpClient(config.cloud.requestTimeoutMs, cfg.caFile), cfg);
  return new BioStar2Source(cfg, api, cloud, state, sourceLog);
}

async function buildOfflineSources(config: AppConfig): Promise<Source[]> {
  const cfg = config.offline;
  if (!cfg) return [];
  const offlineLog = createLogger('offline-controller');
  const cache = new SnapshotStore(path.join(config.stateDir, 'offline.snapshot'), cfg.deviceToken, cfg.deviceId);
  let journal: OfflineJournal | null = null;
  try {
    journal = new OfflineJournal(path.join(config.stateDir, 'offline.sqlite'), cfg.deviceId);
  } catch {
    offlineLog.error('offline journal unavailable; entry disabled and egress held open');
  }
  const cloud = offlineCloud(createFetchClient(config.cloud.requestTimeoutMs, 'error'), config.cloud.baseUrl, cfg);
  const hardware = createHardwareIo(cfg, loopbackActuator(createFetchClient(1500, 'error'), cfg), offlineLog);
  const offline = new OfflineController(cfg, cloud, cache, journal, hardware.actuate, offlineLog, undefined, hardware.canResetEmergency, hardware.outputFault);
  let closeInput: () => Promise<void>;
  try {
    closeInput = await startLocalInput(cfg, offline, offlineLog);
  } catch (error) {
    journal?.close();
    throw error;
  }
  return [
    ...hardware.sources(offline),
    {
      name: 'offline-cloud', pollIntervalSec: Math.min(5, cfg.outageMs / 2000), maxRetryMs: 5_000,
      tick: () => offline.poll(), close: async () => {},
    },
    {
      name: 'offline-egress', pollIntervalSec: 1, maxRetryMs: 2_000,
      tick: () => offline.restoreEgress(hardware.canRelease), close: async () => {
        try {
          await closeInput();
          await hardware.tickOutputs(true);
        } finally { journal?.close(); }
      },
    },
  ];
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const sources = config.sources.map((s) => buildSource(s, config));
  const controller = new AbortController();
  const stop = (signal: string): void => {
    log.info('shutdown requested, finishing in-flight batch', { signal });
    controller.abort();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  sources.push(...await buildOfflineSources(config));
  log.info('started', { sources: sources.map((s) => s.name).join(',') });
  await runSources(sources, controller.signal, log, { secrets: secretsOf(config) });
  log.info('stopped');
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) process.stderr.write(`${error.message}\n`);
  else log.error('fatal', { error: errorMessage(error) });
  process.exit(1);
});
