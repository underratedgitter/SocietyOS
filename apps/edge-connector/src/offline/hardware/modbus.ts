import { createConnection } from 'node:net';
import type { ContactConfig, ModbusEndpoint } from './config';

const IO_TIMEOUT_MS = 500;

// Each connection carries one request, so its transaction ID can be fixed.
async function exchange(endpoint: ModbusEndpoint, fn: number, address: number, value: number, length: number): Promise<Buffer> {
  const request = Buffer.alloc(12);
  request.writeUInt16BE(1, 0);
  request.writeUInt16BE(6, 4);
  request.writeUInt8(endpoint.unitId, 6);
  request.writeUInt8(fn, 7);
  request.writeUInt16BE(address, 8);
  request.writeUInt16BE(value, 10);

  const socket = createConnection({ host: endpoint.host, port: endpoint.port });
  const response = Buffer.alloc(length);
  const fail = new Error('Modbus TCP request failed');
  let size = 0;
  const timer = setTimeout(() => socket.destroy(fail), IO_TIMEOUT_MS);
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () => reject(fail));
      socket.once('connect', () => socket.write(request));
      socket.on('data', (chunk: Buffer) => {
        if (size + chunk.length > length) { reject(fail); return; }
        chunk.copy(response, size);
        size += chunk.length;
        if (size >= 8 && (
          response.readUInt16BE(0) !== 1 || response.readUInt16BE(2) !== 0 ||
          response.readUInt16BE(4) !== length - 6 || response[6] !== endpoint.unitId || response[7] !== fn
        )) { reject(fail); return; }
        if (size === length) resolve(response);
      });
    });
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

export async function readDiscreteInput(config: ContactConfig): Promise<boolean> {
  const response = await exchange(config, 2, config.address, 1, 10);
  if (response[8] !== 1 || (response[9] !== 0 && response[9] !== 1)) throw new Error('invalid Modbus discrete input response');
  return response[9] === 1;
}

export async function writeCoil(config: ModbusEndpoint & { coil: number }, on: boolean): Promise<void> {
  const value = on ? 0xff00 : 0;
  const response = await exchange(config, 5, config.coil, value, 12);
  if (response.readUInt16BE(8) !== config.coil || response.readUInt16BE(10) !== value) {
    throw new Error('invalid Modbus coil acknowledgment');
  }
}
