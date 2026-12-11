import { AuthController } from '../src/auth/auth.controller';
import type { RateLimitService } from '../src/common/rate-limit.service';

const USER_ID = '33333333-3333-4333-8333-333333333333';
const user = { sub: USER_ID, email: 'resident@societyos.dev', name: 'Resident', isPlatformAdmin: false, mustChangePassword: false };
const dto = { currentPassword: 'OldPassword#123', newPassword: 'NewPassword#1234' };
const req = { ip: '10.0.0.9', headers: { 'user-agent': 'jest' } };
const res = { cookie: jest.fn(), clearCookie: jest.fn() };

describe('POST /auth/change-password rate limit', () => {
  it('refuses with 429 once the per-user fail-closed limit is exhausted', async () => {
    const hit = jest.fn().mockResolvedValue({ allowed: false, count: 6, limit: 5 });
    const auth: any = { changePassword: jest.fn() };
    const controller = new AuthController(auth, { hit } as unknown as RateLimitService);

    await expect(controller.changePassword(user, dto, req as any, res as any)).rejects.toMatchObject({
      code: 'RATE_LIMIT_EXCEEDED',
      status: 429,
    });
    expect(hit).toHaveBeenCalledWith(`auth:change-password:user:${USER_ID}`, 5, 15 * 60, { failClosed: true });
    expect(auth.changePassword).not.toHaveBeenCalled();
  });

  it('changes the password while under the limit', async () => {
    const hit = jest.fn().mockResolvedValue({ allowed: true, count: 1, limit: 5 });
    const auth: any = {
      changePassword: jest.fn().mockResolvedValue({
        user: { id: USER_ID, email: user.email, name: user.name },
        expiresIn: 900,
        accessToken: 'access',
        refreshToken: 'refresh',
      }),
    };
    const controller = new AuthController(auth, { hit } as unknown as RateLimitService);

    await controller.changePassword(user, dto, req as any, res as any);

    expect(hit).toHaveBeenCalledWith(`auth:change-password:user:${USER_ID}`, 5, 15 * 60, { failClosed: true });
    expect(auth.changePassword).toHaveBeenCalledWith(USER_ID, dto.currentPassword, dto.newPassword, undefined);
  });
});
