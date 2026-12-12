import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

export const MIN_NODE_MAJOR = 22;
export const MIN_PNPM_MAJOR = 12;

/** Host ports used by the local stack. `container` is the Compose container that may legitimately own it. */
export const PORTS = [
  { port: 5432, name: 'PostgreSQL', container: 'societyos-postgres', blocking: true },
  { port: 6379, name: 'Redis', container: 'societyos-redis', blocking: true },
  { port: 1883, name: 'Mosquitto', container: 'societyos-mosquitto', blocking: true },
  { port: 4000, name: 'API', blocking: false },
  { port: 3000, name: 'web app', blocking: false },
];

export const ENV_FILES = [
  { target: '.env', purpose: 'Compose and web app' },
  { target: 'apps/api/.env', purpose: 'Prisma CLI and API' },
];

const major = (version) => Number.parseInt(String(version).trim().replace(/^v/, ''), 10);

export function checkNode(version) {
  return major(version) >= MIN_NODE_MAJOR
    ? { status: 'ok', label: `Node.js ${version}` }
    : {
        status: 'fail',
        label: `Node.js ${version} is too old (need ${MIN_NODE_MAJOR}+)`,
        fix: 'Install Node.js 22 or newer from https://nodejs.org, then run `corepack enable`.',
      };
}

export function checkPnpm(version) {
  if (!version) {
    return {
      status: 'fail',
      label: 'pnpm not found',
      fix: 'Run `corepack enable` (ships with Node.js), then retry.',
    };
  }
  return major(version) >= MIN_PNPM_MAJOR
    ? { status: 'ok', label: `pnpm ${version}` }
    : {
        status: 'fail',
        label: `pnpm ${version} is too old (need ${MIN_PNPM_MAJOR}+)`,
        fix: 'Run `corepack enable` so the version pinned in package.json is used.',
      };
}

/** `docker` is { installed, daemonRunning } as reported by the caller. */
export function checkDocker(docker) {
  if (!docker.installed) {
    return {
      status: 'fail',
      label: 'Docker not found',
      fix: 'Install Docker Desktop (https://docs.docker.com/get-docker/) and start it.',
    };
  }
  return docker.daemonRunning
    ? { status: 'ok', label: 'Docker is running' }
    : {
        status: 'fail',
        label: 'Docker is installed but its daemon is not running',
        fix: 'Start Docker Desktop and wait until it reports "running", then retry.',
      };
}

/** `busyPorts` holds the ports that refused a bind; `runningContainers` the names of started containers. */
export function checkPorts(busyPorts, runningContainers) {
  return PORTS.filter(({ port }) => busyPorts.includes(port)).map(({ port, name, container, blocking }) => {
    if (container && runningContainers.includes(container)) {
      return { status: 'ok', label: `${name} already running on :${port} (${container})` };
    }
    return {
      status: blocking ? 'fail' : 'warn',
      label: `Port ${port} (${name}) is already in use`,
      fix: `Find the process with \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` and stop it${
        blocking ? '' : ' (or ignore this if the dev server is already running)'
      }.`,
    };
  });
}

export function checkEnvFiles(root, exists = existsSync) {
  return ENV_FILES.filter(({ target }) => !exists(join(root, target))).map(({ target, purpose }) => ({
    status: 'warn',
    label: `${target} is missing (${purpose})`,
    fix: 'Run `pnpm dev:setup`, or copy it from .env.example.',
  }));
}

/** Copies .env.example to each missing env file and returns the files it created. Never overwrites. */
export function ensureEnvFiles(root, copy = copyFileSync, exists = existsSync) {
  const created = [];
  for (const { target } of ENV_FILES) {
    const destination = join(root, target);
    if (exists(destination)) continue;
    copy(join(root, '.env.example'), destination);
    created.push(target);
  }
  return created;
}

export function isPortBusy(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(true));
    server.once('listening', () => server.close(() => resolve(false)));
    server.listen(port, '127.0.0.1');
  });
}

function capture(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** Gathers facts from the machine and returns every check result. */
export async function runPreflight(root) {
  const dockerVersion = capture('docker', ['--version']);
  const daemonRunning = dockerVersion !== null && capture('docker', ['info', '--format', '{{.ServerVersion}}']) !== null;
  const containers = daemonRunning ? (capture('docker', ['ps', '--format', '{{.Names}}']) ?? '').split('\n') : [];
  const busy = [];
  for (const { port } of PORTS) if (await isPortBusy(port)) busy.push(port);
  return [
    checkNode(process.version),
    checkPnpm(capture('pnpm', ['--version'])),
    checkDocker({ installed: dockerVersion !== null, daemonRunning }),
    ...checkPorts(busy, containers),
    ...checkEnvFiles(root),
  ];
}

/**
 * Creates the non-owner role the API connects as so row-level security applies (docs/RLS.md).
 * The password is a development value for the loopback-only Compose database, like the owner's, and
 * reaches the script on stdin so it never appears in a process argument.
 */
export const APP_ROLE_STEP = {
  name: 'Create the RLS app role',
  command: 'sh',
  args: ['infrastructure/scripts/setup-postgres-app-role.sh'],
  env: { COMPOSE_FILE: 'docker-compose.yml' },
  input: 'societyos_app\n',
};

/** Runs steps in order and stops at the first failure so the developer sees exactly where it broke. */
export async function runSteps(steps, run) {
  for (const step of steps) {
    const code = await run(step);
    if (code !== 0) return { ok: false, failed: step };
  }
  return { ok: true };
}

export function formatResult({ status, label, fix }) {
  const tag = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' }[status];
  return `[${tag}] ${label}${fix ? `\n       -> ${fix}` : ''}`;
}
