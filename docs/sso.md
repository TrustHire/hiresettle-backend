# Single Sign-On (SSO) Setup Guide

This guide explains how enterprise customers configure Single Sign-On (SSO) for their company workspace.

> **Current release:** **OIDC (OpenID Connect)** is fully supported. **SAML** is reserved for a later phase — the `protocol` field accepts `SAML`, but configuring a SAML connection is not yet available and will be rejected by the API. See [Protocol support](#protocol-support).

---

## Table of Contents

- [Overview](#overview)
- [Configuration fields](#configuration-fields)
- [Protocol support](#protocol-support)
- [API endpoints](#api-endpoints)
- [Setup guide: Okta](#setup-guide-okta)
- [Setup guide: Azure AD (Microsoft Entra ID)](#setup-guide-azure-ad-microsoft-entra-id)
- [Setup guide: Google Workspace](#setup-guide-google-workspace)
- [Domain verification and auto-join](#domain-verification-and-auto-join)
- [Troubleshooting](#troubleshooting)

---

## Overview

SSO lets members of your organization sign in to the workspace with their existing identity provider (IdP) credentials instead of a separate password. The flow is:

1. A user visits the SSO sign-in URL for your company.
2. The API redirects the user to your identity provider (`GET /auth/sso/oidc/:companyId`).
3. After authenticating, the IdP redirects back to the API callback (`GET /auth/sso/oidc/:companyId/callback`).
4. The API verifies the authorization code and token, then signs the user in (or creates their account if auto-join is enabled for their email domain).

Only company administrators can view or change SSO configuration.

---

## Configuration fields

SSO is configured per company through `PATCH /companies/sso`. The request body (`UpsertSsoConfigDto`) and the stored `CompanySsoConfig` record expose the following fields:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `protocol` | `"OIDC"` \| `"SAML"` | Yes | The SSO protocol to use. Only `OIDC` is supported in this release; `SAML` is reserved for a later phase. |
| `issuer` | string (URL) | Yes for OIDC | The issuer identifier of your identity provider. Used to build the OIDC discovery URL (`<issuer>/.well-known/openid-configuration`) when `metadataUrl` is not supplied. |
| `clientId` | string | Yes for OIDC | The client ID (application ID) issued by your identity provider. |
| `clientSecret` | string | Yes for OIDC | The client secret issued by your identity provider. Stored securely and never returned by `GET /companies/sso`. |
| `metadataUrl` | string (URL) | No | An explicit OIDC discovery/metadata document URL. If omitted, the API derives it from `issuer`. Use this when your IdP publishes discovery at a non-standard location. |
| `defaultRole` | string | No | The workspace role assigned to users who sign in through SSO (for example `member`). Defaults to the standard member role when omitted. |
| `isEnabled` | boolean | No | Whether SSO sign-in is active for the company. Defaults to `false`; set to `true` once configuration is complete. |

> **Note:** `clientSecret` is write-only. `GET /companies/sso` returns the configuration with the secret omitted.

---

## Protocol support

| Protocol | Status |
| --- | --- |
| `OIDC` | **Supported** in this release. |
| `SAML` | **Reserved for a later phase.** Attempting to save a SAML configuration returns an *unsupported protocol* error. |

If you need SAML today, contact your account manager to be notified when SAML support ships.

---

## API endpoints

| Method & path | Purpose |
| --- | --- |
| `GET /companies/sso` | Read the current SSO configuration for your company. |
| `PATCH /companies/sso` | Create or update the SSO configuration (`UpsertSsoConfigDto`). |
| `GET /auth/sso/oidc/:companyId` | Start the OIDC sign-in flow for the given company. Redirects the browser to your identity provider. |
| `GET /auth/sso/oidc/:companyId/callback` | OIDC callback endpoint. Your identity provider must be configured to redirect here. |

The **redirect URI** you register with your identity provider is always:

```
https://<your-api-host>/auth/sso/oidc/<companyId>/callback
```

Replace `<your-api-host>` with the API host for your deployment and `<companyId>` with your company's ID.

---

## Setup guide: Okta

1. Sign in to the Okta Admin Console and go to **Applications → Applications → Create App Integration**.
2. Choose **OIDC – OpenID Connect** and **Web Application**, then click **Next**.
3. Under **General Settings**, give the app a name (for example `Workspace SSO`) and add the sign-in redirect URI:
   ```
   https://<your-api-host>/auth/sso/oidc/<companyId>/callback
   ```
   Add your workspace sign-in URL as a sign-out redirect URI if desired.
4. Under **Assignments**, assign the app to the users or groups who should be able to sign in.
5. Save the app. On the **General** tab, copy the **Client ID** and **Client secret**.
6. Note the **Issuer** shown under **OpenID Connect ID Token** (for example `https://<your-okta-domain>/oauth2/default`). The discovery document is available at:
   ```
   https://<your-okta-domain>/oauth2/default/.well-known/openid-configuration
   ```
7. Configure the workspace with `PATCH /companies/sso`:

   ```json
   {
     "protocol": "OIDC",
     "issuer": "https://<your-okta-domain>/oauth2/default",
     "clientId": "<okta-client-id>",
     "clientSecret": "<okta-client-secret>",
     "defaultRole": "member",
     "isEnabled": true
   }
   ```

8. Test sign-in by visiting `GET /auth/sso/oidc/<companyId>`.

---

## Setup guide: Azure AD (Microsoft Entra ID)

1. In the Azure portal, go to **Microsoft Entra ID → App registrations → New registration**.
2. Enter a name (for example `Workspace SSO`), select the supported account types for your organization, and add the redirect URI:
   - Platform: **Web**
   - Redirect URI:
     ```
     https://<your-api-host>/auth/sso/oidc/<companyId>/callback
     ```
3. Click **Register**. Copy the **Application (client) ID** and the **Directory (tenant) ID**.
4. Go to **Certificates & secrets → Client secrets → New client secret**, create a secret, and copy its **value** immediately (it is shown only once).
5. The issuer is the tenant-specific v2 endpoint:
   ```
   https://login.microsoftonline.com/<tenant-id>/v2.0
   ```
   The discovery document is available at:
   ```
   https://login.microsoftonline.com/<tenant-id>/v2.0/.well-known/openid-configuration
   ```
6. Configure the workspace with `PATCH /companies/sso`:

   ```json
   {
     "protocol": "OIDC",
     "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
     "clientId": "<application-client-id>",
     "clientSecret": "<client-secret-value>",
     "defaultRole": "member",
     "isEnabled": true
   }
   ```

7. Test sign-in by visiting `GET /auth/sso/oidc/<companyId>`.

---

## Setup guide: Google Workspace

1. In the Google Cloud Console, select (or create) a project and go to **APIs & Services → OAuth consent screen**. Configure it as **Internal** for Google Workspace organizations.
2. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
3. Choose **Web application**, give it a name (for example `Workspace SSO`), and add the authorized redirect URI:
   ```
   https://<your-api-host>/auth/sso/oidc/<companyId>/callback
   ```
4. Click **Create** and copy the **Client ID** and **Client secret**.
5. Google's issuer is:
   ```
   https://accounts.google.com
   ```
   The discovery document is available at:
   ```
   https://accounts.google.com/.well-known/openid-configuration
   ```
6. Configure the workspace with `PATCH /companies/sso`:

   ```json
   {
     "protocol": "OIDC",
     "issuer": "https://accounts.google.com",
     "clientId": "<google-client-id>",
     "clientSecret": "<google-client-secret>",
     "defaultRole": "member",
     "isEnabled": true
   }
   ```

7. Test sign-in by visiting `GET /auth/sso/oidc/<companyId>`.

---

## Domain verification and auto-join

Auto-join lets users whose email address belongs to a verified company domain join the workspace automatically the first time they sign in through SSO.

How it works:

1. **Verify your domain.** Add the email domain(s) your organization uses (for example `example.com`) to your company's verified domains. A domain can only be verified by one company at a time.
2. **Enable SSO.** Set `isEnabled: true` on your SSO configuration via `PATCH /companies/sso`.
3. **Sign in through SSO.** When a user completes the OIDC flow at `GET /auth/sso/oidc/:companyId/callback`, the API checks the email address in the verified ID token:
   - If the email domain matches a **verified domain** on the company **and** SSO is enabled, the user is automatically added to the company with the configured `defaultRole`.
   - If the domain is not verified for the company, the user is not auto-joined and must be invited or join manually.
   - If SSO is disabled (`isEnabled: false`), the SSO flow is rejected and no auto-join occurs.

> **Tip:** Verify all domains your organization uses (including any subsidiary or acquired-company domains) before enabling SSO, otherwise users on those domains will not be auto-joined.

---

## Troubleshooting

| Symptom / error | Likely cause | Resolution |
| --- | --- | --- |
| **SSO not enabled** | `isEnabled` is `false` on the company's SSO configuration. | Set `isEnabled: true` via `PATCH /companies/sso` and retry sign-in. |
| **Unsupported protocol** | `protocol` was set to `SAML` (or another unsupported value). | Use `protocol: "OIDC"`. SAML is reserved for a later phase. |
| **Incomplete OIDC configuration** | One or more of `issuer`, `clientId`, or `clientSecret` is missing (and no `metadataUrl` was supplied). | Provide all required OIDC fields via `PATCH /companies/sso`. Confirm with `GET /companies/sso`. |
| **Configuration not found (404)** | No SSO configuration exists for the company, or the `companyId` in the URL is incorrect. | Create the configuration with `PATCH /companies/sso` and verify the `companyId` used in `GET /auth/sso/oidc/:companyId`. |
| **Invalid or expired authorization code** | The callback was reused, delayed, or the redirect URI registered with the IdP does not exactly match `https://<your-api-host>/auth/sso/oidc/<companyId>/callback`. | Start the flow again from `GET /auth/sso/oidc/:companyId`. Confirm the redirect URI in your IdP matches exactly (scheme, host, path, no trailing slash). |
| **Token verification failed** | The ID token signature, issuer, audience (`clientId`), or expiry could not be validated. Common causes: wrong `issuer`, mismatched `clientId`, clock skew, or a rotated `clientSecret`. | Double-check `issuer` and `clientId` against your IdP's discovery document (`<issuer>/.well-known/openid-configuration`). Rotate and re-enter `clientSecret` if it was changed in the IdP. Ensure the IdP and API clocks are synchronized. |
| **Discovery document could not be fetched** | `issuer` or `metadataUrl` is unreachable or malformed. | Verify the URL loads in a browser and returns a JSON discovery document. Supply `metadataUrl` explicitly if your IdP hosts discovery at a non-standard path. |
| **User not auto-joined** | The user's email domain is not verified for the company, or SSO is disabled. | Verify the domain on the company and confirm `isEnabled: true`. |

For further help, contact support with the `companyId`, the endpoint that failed, and the error message returned.