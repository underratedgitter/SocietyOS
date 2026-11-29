import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

type Motion = 'OPEN' | 'HOLD_OPEN' | 'RELEASE_HOLD';
const POINT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class LocalEdgeSimulator {
  private readonly held = new Set<string>();
  private readonly open = new Set<string>();
  private readonly headers: Record<string, string>;

  constructor(
    private readonly connectorPort: number,
    private readonly actuatorPort: number,
    private readonly secret: string,
    private readonly log: (line: string) => void,
  ) {
    this.headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
  }

  status(): string {
    return JSON.stringify({ open: [...this.open], held: [...this.held] });
  }

  isHeld(point: string): boolean {
    return this.held.has(point);
  }

  async signal(route: 'verify' | 'emergency' | 'reset', body?: unknown): Promise<Response> {
    const res = await fetch(`http://127.0.0.1:${this.connectorPort}/${route}`, {
      method: 'POST', headers: this.headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`local connector returned HTTP ${res.status}`);
    return res;
  }

  async listen(): Promise<void> {
    const token = Buffer.from(`Bearer ${this.secret}`);
    const server = createServer({ requestTimeout: 2_000, connectionsCheckingInterval: 1_000 }, (req, res) => {
      const provided = Buffer.from(req.headers.authorization ?? '');
      if (provided.length !== token.length || !timingSafeEqual(provided, token)) {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== 'POST' || req.url !== '/actuate') {
        res.writeHead(404).end();
        return;
      }
      const actuate = async () => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          if (bytes > 1024) throw new Error('actuation body too large');
          chunks.push(chunk);
        }
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> | null;
        const point = input?.accessPointId;
        const command = input?.command;
        if (typeof point !== 'string' || !POINT_ID.test(point) ||
            (command !== 'OPEN' && command !== 'HOLD_OPEN' && command !== 'RELEASE_HOLD')) {
          res.writeHead(400).end();
          return;
        }
        this.apply(point, command);
        res.writeHead(204).end();
      };
      void actuate().catch(() => res.writeHead(400).end());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.actuatorPort, '127.0.0.1', resolve);
    });
  }

  private apply(point: string, command: Motion): void {
    if (command === 'RELEASE_HOLD') {
      if (this.held.delete(point)) this.log(`[LOCAL ACTUATOR] ${point} RELEASE_HOLD`);
      return;
    }
    const changed = command === 'HOLD_OPEN' ? !this.held.has(point) : true;
    if (command === 'HOLD_OPEN') this.held.add(point);
    this.open.add(point);
    if (changed) this.log(`[LOCAL ACTUATOR] ${point} ${command}`);
  }
}

export function localEdgeFromEnv(env: NodeJS.ProcessEnv, log: (line: string) => void): LocalEdgeSimulator | null {
  if (!env.EDGE_SIM_CONNECTOR_PORT) return null;
  const connectorPort = Number(env.EDGE_SIM_CONNECTOR_PORT);
  const actuatorPort = Number(env.EDGE_SIM_ACTUATOR_PORT);
  const secret = env.EDGE_LOCAL_SECRET;
  if (![connectorPort, actuatorPort].every((port) => Number.isInteger(port) && port > 0 && port <= 65535) ||
      connectorPort === actuatorPort || !secret || secret.length < 32) {
    throw new Error('set valid distinct EDGE_SIM_CONNECTOR_PORT, EDGE_SIM_ACTUATOR_PORT and EDGE_LOCAL_SECRET');
  }
  return new LocalEdgeSimulator(connectorPort, actuatorPort, secret, log);
}
