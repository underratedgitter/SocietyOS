import { Injectable, Logger } from '@nestjs/common';
import { getEnv } from '../config';
import { capMockStore } from './redaction';
import { NotificationPayload } from './notification-payload';

export interface SentEmailRecord {
  to: string;
  subject: string;
  template: string;
  provider: string;
  timestamp: string;
  messageId?: string;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);

/** Masks the mailbox name so logs keep the domain for support without exposing the address. */
function maskEmail(address: string): string {
  const at = address.lastIndexOf('@');
  return at > 0 ? `***${address.slice(at)}` : '***';
}

@Injectable()
export class EmailDispatcherService {
  private readonly logger = new Logger(EmailDispatcherService.name);
  private readonly mockSentStore: SentEmailRecord[] = [];

  formatMessage(template: string, payload: NotificationPayload): { subject: string; text: string } {
    if (template === 'RESIDENT_PASSWORD_INVITE') {
      const name = payload.name ? `Hello ${payload.name},\n\n` : '';
      return {
        subject: 'Set your SocietyOS password',
        text:
          `${name}Your society administrator approved your registration. Set your password to sign in:\n\n` +
          `${payload.setPasswordUrl}\n\nThe link works once and expires in 48 hours. ` +
          'If you did not expect this email, ignore it.',
      };
    }
    return { subject: payload.subject || 'SocietyOS notification', text: payload.body || payload.message || `SocietyOS notification: ${template}` };
  }

  async sendEmail(
    to: string,
    template: string,
    payload: NotificationPayload,
  ): Promise<{ success: boolean; messageId: string; provider: string }> {
    const { subject, text } = this.formatMessage(template, payload);
    const env = getEnv();

    if (env.emailProvider === 'resend' && env.resendApiKey && env.emailFrom) {
      return this.sendViaResend(to, subject, text, env.resendApiKey, env.emailFrom);
    }
    if (env.isProduction && env.emailProvider === 'resend') {
      throw new Error("Configured email provider 'resend' is missing required credentials in production");
    }

    // Default: mock dispatcher (production fallback / test / dev). Bodies carry sign-in links; never log them.
    const messageId = `email_mock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.mockSentStore.push({ to, subject, template, provider: 'mock', timestamp: new Date().toISOString(), messageId });
    capMockStore(this.mockSentStore);
    this.logger.log(`[EMAIL-MOCK] Sent ${template} to ${maskEmail(to)} (${messageId})`);
    return { success: true, messageId, provider: 'mock' };
  }

  private async sendViaResend(
    to: string,
    subject: string,
    text: string,
    apiKey: string,
    from: string,
  ): Promise<{ success: boolean; messageId: string; provider: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, text, html: `<p style="white-space:pre-wrap">${escapeHtml(text)}</p>` }),
        signal: controller.signal,
      });
      if (!response.ok) {
        // The body is the provider's error, not the message; the recipient and links stay out of it.
        throw new Error(`Resend email API error HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
      }
      const data = (await response.json()) as { id?: string };
      return { success: true, messageId: data.id || `resend_${Date.now()}`, provider: 'resend' };
    } finally {
      clearTimeout(timeout);
    }
  }

  getMockSentStore(): SentEmailRecord[] {
    return [...this.mockSentStore];
  }

  clearMockSentStore(): void {
    this.mockSentStore.length = 0;
  }
}
