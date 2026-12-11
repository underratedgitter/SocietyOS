import { EmailDispatcherService } from '../src/notifications/email-dispatcher.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PushDispatcherService } from '../src/notifications/push-dispatcher.service';
import { SmsDispatcherService } from '../src/notifications/sms-dispatcher.service';
import { WhatsappDispatcherService } from '../src/notifications/whatsapp-dispatcher.service';
import * as config from '../src/config';

const LINK = 'http://localhost:3000/set-password#token=abc.def';
const INVITE = { name: 'Asha <b>Rao</b>', setPasswordUrl: LINK, expiresAt: '2026-12-11T00:00:00.000Z' };

function useEnv(overrides: Record<string, unknown>) {
  jest.spyOn(config, 'getEnv').mockReturnValue({ emailProvider: 'mock', isProduction: false, ...overrides } as never);
}

afterEach(() => jest.restoreAllMocks());

describe('EmailDispatcherService', () => {
  it('words the password invite with the link and a 48 hour expiry', () => {
    const { subject, text } = new EmailDispatcherService().formatMessage('RESIDENT_PASSWORD_INVITE', INVITE);
    expect(subject).toBe('Set your SocietyOS password');
    expect(text).toContain(LINK);
    expect(text).toContain('48 hours');
  });

  it('uses the mock provider by default and never logs the link or the full address', async () => {
    useEnv({});
    const email = new EmailDispatcherService();
    const logs: string[] = [];
    jest.spyOn((email as any).logger, 'log').mockImplementation((message: unknown) => { logs.push(String(message)); });
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(email.sendEmail('asha@example.com', 'RESIDENT_PASSWORD_INVITE', INVITE)).resolves.toMatchObject({ success: true, provider: 'mock' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(email.getMockSentStore()).toHaveLength(1);
    expect(email.getMockSentStore()[0]).toMatchObject({ to: 'asha@example.com', template: 'RESIDENT_PASSWORD_INVITE' });
    expect(logs.join('\n')).toContain('***@example.com');
    expect(logs.join('\n')).not.toContain('asha@');
    expect(logs.join('\n')).not.toContain('set-password');
  });

  it('sends through Resend with the key, escaping the name in the HTML part', async () => {
    useEnv({ emailProvider: 'resend', resendApiKey: 're_test_key', emailFrom: 'SocietyOS <no-reply@example.com>' });
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'msg_1' }), { status: 200 }));

    const result = await new EmailDispatcherService().sendEmail('asha@example.com', 'RESIDENT_PASSWORD_INVITE', INVITE);
    expect(result).toEqual({ success: true, messageId: 'msg_1', provider: 'resend' });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer re_test_key');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ from: 'SocietyOS <no-reply@example.com>', to: ['asha@example.com'], subject: 'Set your SocietyOS password' });
    expect(body.text).toContain(LINK);
    expect(body.html).toContain('Asha &lt;b&gt;Rao&lt;/b&gt;');
    expect(body.html).not.toContain('<b>');
  });

  it('fails the delivery (so the outbox retries) when the provider rejects it', async () => {
    useEnv({ emailProvider: 'resend', resendApiKey: 're_test_key', emailFrom: 'no-reply@example.com' });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"message":"bad"}', { status: 422 }));
    await expect(new EmailDispatcherService().sendEmail('asha@example.com', 'RESIDENT_PASSWORD_INVITE', INVITE))
      .rejects.toThrow('Resend email API error HTTP 422');
  });

  it('refuses to fall back to the mock in production when Resend lacks credentials', async () => {
    useEnv({ emailProvider: 'resend', isProduction: true });
    await expect(new EmailDispatcherService().sendEmail('asha@example.com', 'RESIDENT_PASSWORD_INVITE', INVITE))
      .rejects.toThrow('missing required credentials in production');
  });
});

describe('outbox delivery of EMAIL notifications', () => {
  function setup(userEmail: string | null) {
    const rows = [{ id: 'n1', channel: 'EMAIL', template: 'RESIDENT_PASSWORD_INVITE', payload: { ...INVITE }, attempts: 0, userId: 'user-1' }];
    const prisma: any = {
      notification: {
        findMany: jest.fn(async ({ where }: any) => rows.filter((r) => !where.channel?.in || where.channel.in.includes(r.channel))),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      user: { findUnique: jest.fn().mockResolvedValue(userEmail ? { email: userEmail } : null) },
      pushDeviceToken: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const emailDispatcher = new EmailDispatcherService();
    const send = jest.spyOn(emailDispatcher, 'sendEmail').mockResolvedValue({ success: true, messageId: 'm', provider: 'mock' });
    const service = new NotificationsService(
      prisma, new SmsDispatcherService(), new WhatsappDispatcherService(), new PushDispatcherService(prisma), emailDispatcher,
    );
    return { prisma, send, service };
  }

  it('looks up the recipient by user, sends, and strips the link from the stored row', async () => {
    useEnv({});
    const { prisma, send, service } = setup('asha@example.com');
    await service.drain();
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'user-1' }, select: { email: true } });
    expect(send).toHaveBeenCalledWith('asha@example.com', 'RESIDENT_PASSWORD_INVITE', expect.objectContaining({ setPasswordUrl: LINK }));
    const update = prisma.notification.update.mock.calls[0][0];
    expect(update.data.status).toBe('SENT');
    expect(update.data.payload).not.toHaveProperty('setPasswordUrl');
  });

  it('retries, without sending, when the user has no address', async () => {
    useEnv({});
    const { prisma, send, service } = setup(null);
    await service.drain();
    expect(send).not.toHaveBeenCalled();
    expect(prisma.notification.update.mock.calls[0][0].data).toMatchObject({
      status: 'PENDING', lastError: expect.stringContaining('NO_RECIPIENT'),
    });
  });
});
