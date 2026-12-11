/**
 * Free-form template data from the outbox's JSON payload column. Templates read fields by name and
 * format them (amounts, dates), so the shape is intentionally open.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- open JSON payload read by name in templates
export type NotificationPayload = Record<string, any>;
