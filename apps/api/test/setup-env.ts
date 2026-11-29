// CI sets these for the e2e/browser steps (plain http, mock gateway). Unit tests that
// flip NODE_ENV=production must not inherit them, or production config validation throws.
delete process.env.COOKIE_SECURE;
delete process.env.PAYMENTS_MOCK_MODE;
