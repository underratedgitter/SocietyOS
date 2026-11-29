const DAY_MS = 86_400_000;

export const PRIVACY_NOTICE_VERSION = '2026-11-30-draft-1';
export const BIOMETRIC_NOTICE_VERSION = '2026-11-30-biometric-1';
export const TOMBSTONE = '[Erased]';

export function erasureEligibleAt(requestedAt: Date, days: number): Date {
  return new Date(requestedAt.getTime() + days * DAY_MS);
}

export function retentionCutoffs(now: Date, policy: {
  visitorRetentionDays: number;
  eventRetentionDays: number;
  expiredSessionRetentionDays: number;
  expiredIdempotencyRetentionDays: number;
}) {
  const cutoff = (days: number) => new Date(now.getTime() - days * DAY_MS);
  return {
    visitors: cutoff(policy.visitorRetentionDays),
    events: cutoff(policy.eventRetentionDays),
    sessions: cutoff(policy.expiredSessionRetentionDays),
    idempotency: cutoff(policy.expiredIdempotencyRetentionDays),
  };
}
