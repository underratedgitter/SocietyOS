# Changelog

## Unreleased

- Isolated API unit tests from the HTTP cookie and payment settings used by CI integration tests.
- Hardened production startup against example credentials and insecure origins.
- Excluded demo seed data from container builds and blocked the seed in production.
- Restricted the production HTTP proxy’s default host bind to loopback.
- Added workspace linting to CI.
