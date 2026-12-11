import { ExecutionContext } from '@nestjs/common';
import { DeviceAuthGuard } from '../src/devices/device-auth.guard';
import { sha256 } from '../src/common/crypto.util';

const TOKEN = 'device-token-0123456789abcdef';

function setup(protocol: string) {
  const prisma: any = {
    deviceCredential: {
      findUnique: jest.fn().mockResolvedValue({
        tokenHash: sha256(TOKEN),
        revokedAt: null,
        device: {
          id: 'device-1',
          deviceUid: 'gate-1',
          societyId: '11111111-1111-4111-8111-111111111111',
          name: 'Main gate',
          status: 'ACTIVE',
          protocol,
        },
      }),
    },
  };
  const req: Record<string, unknown> = { headers: { authorization: `Bearer ${TOKEN}` } };
  const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { guard: new DeviceAuthGuard(prisma as any), req, context };
}

describe('DeviceAuthGuard protocol check', () => {
  it.each(['HIKVISION_ISAPI', 'DAHUA_HTTP'])(
    'refuses a %s push-URL token as a device-API bearer token',
    async (protocol) => {
      const { guard, req, context } = setup(protocol);

      await expect(guard.canActivate(context)).rejects.toMatchObject({
        code: 'DEVICE_PROTOCOL_MISMATCH',
        status: 403,
      });
      expect(req.device).toBeUndefined();
    },
  );

  it.each(['NATIVE', 'GENERIC_WEBHOOK', 'SUPREMA_BIOSTAR2', 'MATRIX_COSEC'])(
    'accepts a %s device bearer token',
    async (protocol) => {
      const { guard, req, context } = setup(protocol);

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.device).toMatchObject({ id: 'device-1', protocol });
    },
  );
});
