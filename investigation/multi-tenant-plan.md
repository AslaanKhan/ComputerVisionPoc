# Multi-tenant platform plan: accounts, organisations, sharing, scale

Written 2026-12-22. Nothing here is built yet. It replaces section 1 ("User management") of
[plan-users-streams-hikvision.md](plan-users-streams-hikvision.md). Section 2 of that file (shared
streams) is folded in here.

## 1. Who uses it

| Who | Example | What they need |
|---|---|---|
| **Individual** | A shop owner with one recorder | Sign up, connect their own recorder, watch on a phone, share with family or staff |
| **Organisation** | Us, a company with several offices | Many recorders and sites; their own staff with different rights; sharing with other accounts |
| **Integrator / installer (reseller)** | An installer looking after 50 customers | Connect recorders for customers, keep service access, hand ownership to the customer, see fleet health |
| **Guest / outside party** | Police, an insurer, a security agency, a temporary guard | Time-limited access to a few cameras or a clip, with nothing else visible |

**Design decision: everything is an organisation.** An individual who signs up gets a personal
organisation of one. There is one code path, and a person can be in several organisations at once,
like Slack or GitHub. This avoids the classic mistake of building "users" first and bolting
"companies" on later.

## 2. Data model

```
Organisation (tenant)
 ├─ parent_org_id        → integrator over customer orgs (max depth 2)
 ├─ Sites                → office / branch / home (address, time zone)
 │   └─ Recorders        → brand, connection (Auto Connect / ISUP / direct), encrypted credentials
 │       └─ Cameras      → channel, streams, privacy masks
 ├─ Memberships          → user + org + role (Owner, Admin, Operator, Viewer, or custom)
 ├─ Groups               → "Guards – night shift", "Branch managers"
 ├─ Grants               → who (user | group | other org) can do what on which resource
 ├─ Share links          → signed, expiring, optional password, view-only
 ├─ Views, tours, bookmarks, evidence packs, settings backups, clips
 ├─ Audit log            → append-only
 └─ Plan and quotas      → recorders, cameras, viewers, storage, export minutes
User (global identity: email, password hash, 2FA, passkeys, SSO links, sessions)
```

**Grants are the heart of it**, a small relationship model in the style of Google Zanzibar:
- **Subject:** a user, a group, or a whole other organisation (cross-org sharing).
- **Resource:** an org, site, recorder or camera. A grant on a site covers its recorders and cameras.
- **Permissions:**
  - watching: `live`, `playback`;
  - files: `export`, `evidence`;
  - control: `ptz`, `talk`, `audio`;
  - settings: `settings.read`, `settings.write`;
  - administration: `recorders.manage`, `members.manage`, `shares.manage`, `audit.read`, `billing`.
- **Limits:** an optional time window (from–to), weekly schedule (e.g. a guard only during the
  shift), IP allowlist, and "playback only up to N days back".
- **Roles** are named sets of permissions. Custom roles are a premium feature.

One function decides everything: `can(subject, action, resource, context)`. It is used by every API
route, the media WebSocket, exports, share links and webhooks. The UI only hides buttons; **the
server is what refuses**. Results are cached per session for a few seconds and dropped on any
change to the grants.

## 3. Identity and sign-in

| Part | Plan |
|---|---|
| Accounts | Email and password (argon2id), email verification, invitations by email. |
| Second factor | TOTP and passkeys (WebAuthn) from day one. An org can require 2FA. |
| SSO | Google and Microsoft (OIDC) for organisations; SAML later, for enterprise. |
| Sessions | Server-side sessions (Redis), HttpOnly Secure SameSite cookies; "sign out everywhere"; device list. |
| Brute force | Per-account and per-IP limits, lockout with backoff, alerts on suspicious sign-ins. |
| Machine access | Per-org API keys with scopes, and signed webhooks. |
| Platform staff | A separate "platform admin" role for us. Support access needs the customer's consent, has a time limit, and is audit-logged. |

## 4. Connecting recorders safely across many tenants

Today one Registration ID or device ID names a recorder globally. With many tenants that is a
hijack risk, so:
- **We issue the IDs.** Adding a recorder creates a random Registration ID (CP Plus) or a device ID
  plus a **per-recorder ISUP key** (Hikvision). The app shows them as a setup code or QR code to
  enter on the recorder. This also closes security-review MEDIUM-9.
- **Claiming:** a recorder belongs to exactly one org. It is only claimed after it dials in with
  the issued ID and, for CP Plus, its certificate is approved (built today).
- **Transfer:** an installer can hand a recorder to a customer org and keep a service grant.
- **Credentials:** recorder passwords are encrypted at rest with envelope encryption: one data key
  per org, wrapped by a master key in AWS KMS. They are never returned to a browser. This also
  closes LOW-3.

## 5. Architecture that scales

**Approach: a modular monolith first, split only where the load forces it.** The code is organised
into strict modules: tenancy, identity, devices, media, recordings, jobs, notifications, billing.
It runs as **four process types**, so each scales on its own:

| Process | Holds | Scales by |
|---|---|---|
| **web/api** (Node, stateless) | UI, REST, auth, the policy check | more copies behind the load balancer |
| **connectors** (stateful) | CP Plus Auto Connect listeners, ISUP gateways (C++ SDK) | sharding recorders: each recorder is given a connector address at onboarding (e.g. `c1.<domain>:7000`, `isup1.<domain>:7660`). A device registry in Redis maps recorder → connector. |
| **media** (go2rtc nodes) | live and playback fan-out, WebRTC | adding nodes. One pull per camera per node, copied to every viewer; TURN (coturn) for viewers behind strict NATs |
| **workers** | exports, evidence packs, previews, health polling, notifications | queue depth (BullMQ on Redis) |

**Shared services:**

| Service | Use |
|---|---|
| **PostgreSQL** | Everything relational. `org_id` on every tenant row, plus **Row-Level Security** as a second lock, so a missed `WHERE` can't leak data across tenants. |
| **Redis** | Sessions, device registry, rate limits, the job queue, the grants cache. |
| **S3** | Clips, evidence packs, previews and snapshots, under `org/<id>/…` prefixes. Downloads use short-lived signed URLs. Lifecycle rules handle retention. |
| **Event bus** (Redis streams first, NATS later if needed) | Recorder events go to notifications, webhooks and the audit log. |

**Cost control.** The real cost driver is video bandwidth, not CPU:
- sub streams are the default in grids;
- "one pull, many viewers" fan-out;
- per-org caps on concurrent streams;
- bandwidth is metered per org, which feeds billing.

**Regions.** Start in India (Mumbai). Plan for a dedicated deployment for large enterprise or
government customers: the same code with a different config.

## 6. What puts us ahead of the market

| Competitors today | Our edge |
|---|---|
| Hik-Connect and DMSS: one brand each; sharing is basic | **Many brands in one account**, with no port forwarding (built) |
| Verkada, Rhombus, Spot AI: need their own cameras | **Works with the recorders people already have** |
| Installer portals are separate, brand-locked tools | **Integrator → customer hierarchy**, service grants, fleet health, ownership transfer, white-label branding and custom domain per integrator |
| Sharing is all-or-nothing | **Time-boxed and scheduled grants**, per-camera rights, guest links with expiry, cross-org sharing |
| Little accountability | **Audit log**, evidence packs with SHA-256 certificates (built), settings changes with backup and undo (built) |
| Health is per device | **Fleet health:** recording gaps, disk failures, offline cameras, alerts across every site |
| Closed | **API keys and webhooks** per org |
| – | Later: AI on the customer's own GPU or ours (kept internal for now, by decision) |

## 6a. Decisions added 2026-12-22 (user)

**1. Everything is a switch (feature catalogue and entitlements).**
- Every capability is a **feature key** in one catalogue, for example `live.view`, `live.lowLatency`,
  `live.tours`, `live.popout`, `live.replay`, `recordings.playback`, `recordings.export`,
  `recordings.evidence`, `recordings.bookmarks`, `settings.write`, `alerts.live`, `talk`, `ptz`,
  `sharing.guestLinks`, `sharing.crossOrg`, `audit.log`, `api.keys`, `whiteLabel`, `ai.lab`.
- Some features carry **limits**: recorders, cameras, concurrent viewers, storage GB, export minutes
  per month, members.
- **A plan is only a named preset of switches and limits.** Each organisation can then be adjusted
  one switch at a time, so we sell **customised plans**, not fixed packages.
- **Three layers decide** whether something works. All three must say yes:
  1. **Platform kill switch:** we can turn a feature off everywhere, e.g. during an incident.
  2. **Organisation entitlement:** the org's plan plus its overrides.
  3. **Person's permission:** their role and grants in that org.
- **A child org can never have a feature its parent doesn't have.** An integrator can only resell
  what we enabled for them.
- The UI reads one "what can I use here" answer and hides the rest. The server refuses anyway.

**2. Roles are fully configurable.**
- Built-in role templates: Owner, Admin, Operator, Viewer, Guard, Installer.
- Every org can create its own roles from any permissions its entitlements allow.
- Permissions map one-to-one to feature keys plus management actions.

**3. Super admin and our own organisation.**
- The **platform organisation** is ours. It holds platform roles:
  - **Super Admin:** everything, including other platform admins and global kill switches;
  - **Platform Admin**;
  - **Support**;
  - **Billing**;
  - **Read-only auditor**.
- **Platform staff are not limited to child orgs.** A super admin gives each staff member access to
  *all* orgs or a chosen list, and with which platform role.
- **"Enter an organisation":** staff with access can open any org and act there **as themselves**,
  with a visible banner. Everything they do is logged in **both** the platform audit log and the
  customer's audit log.
- **"View as a user"** (impersonation) is for support: see exactly what a customer sees.
  - It needs a reason and lasts a set time, e.g. 30 min.
  - It is **read-only by default**; write actions need a separate, stronger confirmation.
  - Sensitive actions (deleting an org, billing, changing owners, viewing recorder passwords)
    always need the staff member to sign in again, and passwords are never shown.
- **Customer control:** an org can switch on "support access needs our approval". This is itself
  a feature switch, suited to enterprise customers. By default, access is allowed and visible in
  the customer's audit log. This is the usual SaaS norm, and the terms of service will say so.
- **Break-glass:** at least 2 super admins, each with a passkey. There is no shared password.

**4. Small changes to the phases.**
- Sessions start in PostgreSQL. Redis arrives in Phase 4, when it's needed for scale.
- The feature catalogue, entitlements and the platform organisation become part of **Phase 2**.
- The AI lab becomes the switch `ai.lab`: on only for the platform org, off for every customer.

## 7. Phases

Each phase follows TDD, ends with a security review, and is deployed only with approval.

| Phase | What | Rough size |
|---|---|---|
| **0. Foundations** | PostgreSQL and Redis in the stack; repositories in place of JSON files; migrations; a migration of today's `nvrs.json`, views, tours, bookmarks and backups into one first org; S3 for clips and evidence | 3–4 sessions |
| **1. Identity** | Sign-up, sign-in, invitations, sessions, 2FA (TOTP and passkeys), rate limits, account pages; Caddy Basic Auth removed after this | 4–5 sessions |
| **2. Orgs, roles, grants** | Memberships, groups, roles, the `can()` check on every route **and the media path**, sharing UI, guest links, audit log | 5–6 sessions |
| **3. Safe onboarding** | Issued IDs and per-recorder ISUP keys, claim and transfer, encrypted credentials, the setup QR code | 3 sessions |
| **4. Scale-out** | Split into the four process types, device registry, connector sharding, job queue, media nodes, TURN, per-org quotas and metering | 5–6 sessions |
| **5. Business** | Plans and billing (Razorpay or Stripe), integrator hierarchy and white-label, SSO, API keys and webhooks, the platform admin console | 6–8 sessions |
| **6. Phone** | PWA first (push, phone layouts), native later if needed | 3 sessions |

**Before Phase 0 starts, decide:**
1. The domain name (needed for real HTTPS, cookies, email links and per-connector addresses).
2. Email sending: SES, or another provider.
3. Billing provider.
4. Whether integrator white-label is in the first paid release or later.
