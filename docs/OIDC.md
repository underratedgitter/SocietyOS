# OpenID Connect sign-in

SocietyOS can use one OpenID Connect (OIDC) issuer for web sign-in. Users sign in with their SocietyOS password, open **Account → Linked identities**, and enter their current password to link a provider account. Complete the provider flow with the account you want to link and check the email displayed in Account. Privileged users must enroll their SocietyOS authenticator through password sign-in before using OIDC. Future OIDC sign-ins still require the existing SocietyOS second factor for privileged users. The mobile app continues to use password sign-in.

## Operator configuration

Add the following environment variables to the API's `api_config` and restart the API. Apply the `20261130200000_oidc_identities` migration before enabling the feature. Redis 6.2+ must be available to all API replicas. Leave all seven OIDC variables unset to disable the feature.

| Variable | Value |
| --- | --- |
| `OIDC_ISSUER_URL` | Exact issuer in the discovery document's `issuer` field. |
| `OIDC_CLIENT_ID` | Confidential web client ID. |
| `OIDC_CLIENT_SECRET` | Confidential web client secret. Keep access to `api_config` restricted. |
| `OIDC_REDIRECT_URL` | `https://<web-host>/login/oidc`, on the configured `WEB_URL` origin. Register this exact URL with the provider. |
| `OIDC_SCOPES` | Defaults to `openid email profile`. Use a space-separated list containing `openid`. |
| `OIDC_DISPLAY_NAME` | The provider label on the sign-in and Account pages. Defaults to `Single sign-on`. |
| `OIDC_ALLOWED_EMAIL_DOMAINS` | Optional comma-separated list of exact email domains. A subdomain needs its own entry. |

Use HTTPS issuer and redirect URLs in production. A local development issuer and web app may use loopback HTTP. The provider must support discovery, authorization code with S256 PKCE, `client_secret_basic` or `client_secret_post`, and publish asymmetric signing keys via JWKS. Its ID token must include `email` and the literal boolean `email_verified: true`. The allow-list filters email domains. Provider tenant membership and application assignment are configured at the provider.

## Provider setup

### Google

Create a **Web application** OAuth client in the Google Auth Platform and configure the consent screen and authorized redirect URI. Set `OIDC_ISSUER_URL=https://accounts.google.com`, use the Google OAuth client ID and secret, and set `OIDC_DISPLAY_NAME=Google`. Request the default scopes. [Google OpenID Connect guide](https://developers.google.com/identity/openid-connect/openid-connect)

### Microsoft Entra ID

Create a single-tenant app registration, add a **Web** redirect URI, and create a client secret. The tenant-specific v2 issuer is `https://login.microsoftonline.com/<tenant-id>/v2.0`. The standard Entra ID-token claim set does not provide the required boolean `email_verified`. To use Entra accounts, configure an OIDC broker such as Keycloak to trust Entra for authentication, independently verify users' mailbox ownership, and issue the verified email claims. Use that broker's issuer and downstream client credentials in `api_config`. For Keycloak, leave the Entra identity provider's **Trust Email** disabled and require email verification in the realm. Register the broker's Entra callback as the upstream redirect and the SocietyOS callback as the downstream redirect. [Entra OIDC guide](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc) · [Entra ID-token claims](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference) · [Keycloak identity brokering](https://www.keycloak.org/docs/latest/server_admin/)

### Keycloak

In the realm, create an OpenID Connect client with **Client authentication** and **Standard flow** enabled. Set the valid redirect URI to the exact SocietyOS callback, select **S256** for the client PKCE method, and make the email scope available in the ID token. Require email verification in the realm. Set `OIDC_ISSUER_URL=https://<keycloak-host>/realms/<realm>` and use the client ID and secret from Keycloak. [Keycloak Server Administration Guide](https://www.keycloak.org/docs/latest/server_admin/)

## Account ownership and audit

The API binds the provider's exact issuer and subject to the authenticated account after a fresh password check and a successful provider sign-in in the same session. A verified provider email may differ from the SocietyOS email. SocietyOS never uses email to locate an account during OIDC sign-in and never creates an account or assigns a role through OIDC. Unlinked users can sign in with their password to link their identity or ask their society admin for help.

Each callback consumes a five-minute browser-bound transaction from Redis. The web page submits the callback to the same-origin API and removes the query string. Redact query strings for `/login/oidc` in ingress and request logging. The query contains a short-lived authorization code. The API does not persist provider tokens and uses the normal SocietyOS cookies and refresh sessions.

Privileged OIDC sign-ins require a code from an authenticator already enrolled in SocietyOS. Sign in with your password to enroll an authenticator or use a recovery code. **Unlink** removes the provider identity and invalidates any pending OIDC MFA challenge for that link. Already-issued sessions follow the normal SocietyOS logout, expiry and revocation lifecycle. Signing out of SocietyOS leaves the provider's browser session in place.

Audit records include link creation and removal, failed OIDC sign-ins, OIDC steps awaiting MFA, and successful OIDC sign-ins. An MFA-gated sign-in is recorded as successful after the second factor passes. Treat the configured issuer and its discovery endpoints as trusted identity infrastructure. Keep provider client credentials private and restart the API if discovery endpoints change.
