// Invitations (spec §10.8, §12.9, T3.13).
//
// The admin side runs as the actor, in a tenant transaction of their org: members.manage, a role and
// groups within the inviter's own rights (§7.3), and limit.members, where members and pending
// invitations count together (checkLimit, inside the creating transaction). Inviting an address that
// already has a pending invitation replaces it. At most `perDay` (50) are created or resent a day per org.
//
// The public side (show, accept) is by token, through db.system('auth'): the person accepting is not a
// member yet, so nvr_app cannot see the invitation. Accepting:
//   - signed in: the account's email must be the invited one (EMAIL_MISMATCH), it joins, and the
//     session moves to the org;
//   - signed out: the address must have no account yet (ACCOUNT_EXISTS: sign in first); a new account
//     is made (the link proves the address, so it is verified) with the name and password, it joins, and
//     a session is made there: a 'setup' session (TOTP only) when the org requires 2FA. A closed account
//     (close-account.js) counts as none: its row is reopened with the new name and password.
// The invitation is spent in the same transaction as the membership, so a link joins once.
//
// An invitation can also carry places with their own access (invitation-access.js, migration 0034): `access`,
// given as grants in the accepting transaction with the inviter's rights at that moment. With `access` the org
// role may be left out: the person then has only the chosen places.
//
// The same page and routes take a share invitation (share-email.js, deps.shares): someone given access
// to part of the org by email before they had an account. Accepting one makes the account (or takes the
// signed-in one) but joins nothing; once that has committed, the grant is given as the sharer.
//
// The email (option (a) of the T3.13 brief): the outbox is nvr_system only, and the invitation is made in
// a tenant transaction. So the invitation commits first, then the email is enqueued in its own
// db.system('auth') transaction, under an id derived from the invitation id and its token hash
// (stableMailId): enqueueing it again can never queue a second copy. Safe because the email is not what
// makes the invitation work: if the enqueue fails, the admin gets the link instead (emailed: false), and a
// resend makes a new token (a new id). The link is returned whenever nothing was emailed, which is always
// while there is no mail provider (delivers: false, the dev mailer).
import { z } from 'zod';
import { can } from '../policy/can.js';
import { audited, authorize, checkDeps, orgIdOf, orgRef, runInOrg, userIdOf } from '../tenancy/actor.js';
import { checkLimit } from '../tenancy/limits.js';
import { TenancyError, parseInput } from '../tenancy/errors.js';
import { accessListSchema } from '../tenancy/access-shape.js';
import { ROLE_UNIQUE } from '../tenancy/roles.js';
import { uuid } from '../tenancy/validate.js';
import { checkPasswordPolicy } from './password-policy.js';
import { hashPassword } from './passwords.js';
import { ipSubject } from './throttle.js';
import { tokenLink } from './email/links.js';
import { stableMailId } from './email/outbox.js';
import { NO_AUDIT } from './sign-in.js';
import { DISPLAY_NAME_MAX, withoutControl } from './names.js';
import { assertMayResend, giveInvitedAccess, prepareAccess, setInviter } from './invitation-access.js';
import {
  INVITE_DAYS, assertGroups, assertNotMember, assertNotSelf, findLive, giveableRole, hasTotp, hashOf, insertInvitation,
  invitationError, isToken, joinOrg, listPending, lockOutranked, mailNames, newToken, readPending,
  renewToken, replacePending, toPublicView,
} from './invitation-rows.js';

export { INVITE_DAYS } from './invitation-rows.js';

/** What an audit row says of the places: which, and the role on each. */
const accessForAudit = (access) => access.map(({ resource, roleId }) => ({ ...resource, roleId }));

const DAY = 86_400_000;
const MINUTE = 60_000;
/** Spec §10.7: invitations sent, 50 a day per org. */
export const INVITES_PER_DAY = 50;
/** Opening or accepting invitation links, per client address (like share-link opens, §10.7). */
export const PUBLIC_PER_MINUTE = 30;
const MAX_GROUPS = 50;

const createSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  roleId: uuid.optional(),
  groupIds: z.array(uuid).max(MAX_GROUPS).default([]).transform((ids) => [...new Set(ids)]),
  access: accessListSchema.optional(),
}).superRefine((v, ctx) => {
  if (!v.roleId && !v.access) ctx.addIssue({ code: 'custom', path: ['roleId'], message: 'This is required.' });
});
// The account's display name column holds 1-DISPLAY_NAME_MAX characters (names.js).
const newAccountSchema = z.strictObject({
  displayName: withoutControl(z.string().trim().min(1, { message: 'Type your name.' }).max(DISPLAY_NAME_MAX, { message: `Use at most ${DISPLAY_NAME_MAX} characters.` })),
  password: z.string().min(1).max(1024),
});

/**
 * @param {{
 *   db: import('../db/tx.js').Db,                      // tenant transactions (the admin side)
 *   sys: import('../db/tx.js').SystemDb,               // systemFor('src/identity/invitations.js')
 *   outbox: { compose: Function, enqueue: Function },
 *   sessions: { create: Function, setActiveOrg: Function },
 *   throttle: { hit: Function, recordSuccess: Function },
 *   publicUrl: string,
 *   delivers?: boolean,          // a real mail provider is set up (false with the dev mailer)
 *   hasher?: { hash: (password: string) => Promise<string> },
 *   audit?: import('../tenancy/actor.js').Audit,
 *   log?: { warn?: (m: string) => void },
 *   perDay?: number, publicPerMinute?: number,
 *   shares?: { findLive: Function, spend: Function, give: (inv: object, userId: string) => Promise<object|null> },
 * }} deps
 */
export function createInvitations(deps) {
  checkDeps(deps);
  const { sys, outbox, sessions, throttle, publicUrl, delivers = false, hasher = { hash: hashPassword },
    audit = NO_AUDIT, log, perDay = INVITES_PER_DAY, publicPerMinute = PUBLIC_PER_MINUTE, shares = null } = deps;
  if (!sys || typeof sys.system !== 'function') throw new TypeError('invitations need the system capability');
  tokenLink(publicUrl, 'invite', 'x'.repeat(43)); // checks the public URL at start
  const tenancy = { db: deps.db, audit };

  const limited = async (key, limit, windowMs) => {
    const r = await throttle.hit({ key, limit, windowMs });
    if (!r.allowed) throw invitationError('RATE_LIMITED', { retryAfter: r.retryAfter ?? 1 });
  };
  const managesShares = (actor) => can(actor.principal, 'grants.manage', orgRef(actor), actor.ctx, actor.snapshot).allow;
  const inviterOf = (actor) => {
    const userId = userIdOf(actor);
    if (!userId) throw new TenancyError('PERMISSION_DENIED');
    return userId;
  };

  /** Queues the email after the invitation committed; the answer's emailed / link. */
  async function deliver(view, names, token) {
    const link = tokenLink(publicUrl, 'invite', token);
    try {
      const id = stableMailId(`invitation:${view.id}:${hashOf(token).toString('hex')}`);
      const mail = await outbox.compose({ to: view.email, template: 'invitation',
        params: { link, orgName: names.orgName, inviterName: names.inviterName, days: INVITE_DAYS } }, { id });
      await sys.system('auth', (q) => outbox.enqueue(q, mail));
    } catch (err) {
      log?.warn?.(`invitation ${view.id}: the email was not queued (${err?.code ?? err?.name ?? 'error'}); the link was given to the admin`);
      return { emailed: false, link };
    }
    return delivers ? { emailed: true } : { emailed: false, link };
  }

  /** The checked role and places; access null for an invitation made with a role only, as older clients send it. */
  async function whatIsGiven(actor, q, orgId, { roleId, groupIds, access }) {
    if (access) return prepareAccess(tenancy, actor, q, { orgId, roleId, groupIds, access });
    const role = await giveableRole(actor, q, orgId, roleId);
    await assertGroups(actor, q, orgId, groupIds);
    return { roleId: role.id, access: null };
  }

  async function create(actor, input) {
    const body = parseInput(createSchema, input);
    authorize(actor, 'members.manage');
    const orgId = orgIdOf(actor);
    const invitedBy = inviterOf(actor);
    await limited(`invite:${orgId}`, perDay, DAY);
    const token = newToken();
    const made = await runInOrg(tenancy, actor, { write: true, unique: ROLE_UNIQUE }, async (q) => {
      await assertNotSelf(q, invitedBy, body.email);
      await assertNotMember(q, orgId, body.email);
      const { roleId, access } = await whatIsGiven(actor, q, orgId, body);
      await replacePending(actor, q, orgId, body.email);
      await checkLimit(q, { orgId, key: 'limit.members', entitlements: actor.snapshot.entitlements });
      const id = await insertInvitation(q, { orgId, email: body.email, roleId, groupIds: body.groupIds, access,
        tokenHash: hashOf(token), invitedBy });
      await audited(tenancy, actor, q, { action: 'invitation.create', resourceType: 'invitation', resourceId: id,
        details: { email: body.email, roleId, groupIds: body.groupIds, ...(access ? { access: accessForAudit(access) } : {}) } });
      return { view: await readPending(q, orgId, id, managesShares(actor)), names: await mailNames(q, orgId, invitedBy) };
    });
    return Object.freeze({ ...made.view, ...(await deliver(made.view, made.names, token)) });
  }

  async function resend(actor, givenId) {
    const id = parseInput(uuid, givenId);
    authorize(actor, 'members.manage');
    const orgId = orgIdOf(actor);
    const invitedBy = inviterOf(actor);
    await limited(`invite:${orgId}`, perDay, DAY);
    const token = newToken();
    const made = await runInOrg(tenancy, actor, { write: true }, async (q) => {
      const row = await lockOutranked(actor, q, orgId, id);
      // An expired invitation was not counted; reviving it counts again.
      if (row.expired) await checkLimit(q, { orgId, key: 'limit.members', entitlements: actor.snapshot.entitlements });
      if (row.access) {
        await assertMayResend(actor, q, orgId, row);
        await setInviter(actor, q, id);
      }
      await renewToken(q, id, hashOf(token));
      await audited(tenancy, actor, q, { action: 'invitation.resend', resourceType: 'invitation', resourceId: id });
      return { view: await readPending(q, orgId, id, managesShares(actor)), names: await mailNames(q, orgId, invitedBy) };
    });
    return Object.freeze({ ...made.view, ...(await deliver(made.view, made.names, token)) });
  }

  async function revoke(actor, givenId) {
    const id = parseInput(uuid, givenId);
    authorize(actor, 'members.manage');
    const orgId = orgIdOf(actor);
    await runInOrg(tenancy, actor, { write: true }, async (q) => {
      await lockOutranked(actor, q, orgId, id);
      await q.query('update app.invitations set revoked_at = now() where id = $1', [id]);
      await audited(tenancy, actor, q, { action: 'invitation.revoke', resourceType: 'invitation', resourceId: id });
    });
  }

  async function list(actor) {
    authorize(actor, 'members.manage');
    return runInOrg(tenancy, actor, { write: false }, (q) => listPending(q, orgIdOf(actor), managesShares(actor)));
  }

  /** The public page. @param {{ token: string, ip?: string }} input */
  async function show({ token, ip }) {
    await limited(`invite-open:${ipSubject(ip)}`, publicPerMinute, MINUTE);
    if (!isToken(token)) throw invitationError('TOKEN_INVALID');
    const row = await sys.system('auth', (q) => findAny(q, hashOf(token)));
    if (!row) throw invitationError('TOKEN_INVALID');
    return toPublicView(row);
  }

  /** A live invitation to join, else a live share invitation (when shares are set up), else null. */
  const findAny = async (q, tokenHash, opts) => (await findLive(q, tokenHash, opts))
    ?? (shares ? shares.findLive(q, tokenHash, opts) : null);

  /**
   * Spends the invitation for userId: joins the org with the places it gives, or (a share invitation) only
   * marks it accepted. ALREADY_MEMBER / TOKEN_INVALID / ACCESS_CHANGED roll it all back.
   */
  async function spend(q, tokenHash, check) {
    const inv = await findAny(q, tokenHash, { lock: true });
    if (!inv) throw invitationError('TOKEN_INVALID');
    const userId = await check(inv);
    if (inv.kind === 'share') {
      await shares.spend(q, inv, userId);
    } else {
      await joinOrg(q, inv, userId);
      await giveInvitedAccess(tenancy, q, inv, userId, Date.now());
    }
    return { inv, userId };
  }

  async function acceptSignedIn({ tokenHash, principal }) {
    return sys.system('auth', async (q) => {
      const { inv, userId } = await spend(q, tokenHash, async (live) => {
        const { rows: [me] } = await q.query("select email::text as email from app.users where id = $1 and status = 'active' for share", [principal.userId]);
        if (!me || me.email.toLowerCase() !== live.email.toLowerCase()) throw invitationError('EMAIL_MISMATCH');
        return principal.userId;
      });
      await q.query('update app.users set email_verified_at = coalesce(email_verified_at, now()) where id = $1', [userId]);
      return { inv, userId, needsTotp: inv.require_mfa && !(await hasTotp(q, userId)) };
    });
  }

  async function acceptNew({ tokenHash, displayName, password, ip, userAgent }) {
    const body = parseInput(newAccountSchema, { displayName, password });
    const peek = await sys.system('auth', (q) => findAny(q, tokenHash));
    if (!peek) throw invitationError('TOKEN_INVALID');
    if (peek.account_id) throw invitationError('ACCOUNT_EXISTS');
    const policy = checkPasswordPolicy(body.password, { email: peek.email });
    if (!policy.ok) throw new TenancyError('VALIDATION', { message: 'Choose a stronger password.', details: { problems: [...policy.problems] } });
    const phc = await hasher.hash(body.password);
    const done = await sys.system('auth', async (q) => {
      const { inv, userId } = await spend(q, tokenHash, async (live) => {
        const { rows: [user] } = await q.query(`insert into app.users (email, display_name, email_verified_at)
          values ($1, $2, now()) on conflict (email) do update set display_name = excluded.display_name,
            email_verified_at = excluded.email_verified_at, status = 'active'
          where app.users.status = 'deleted' returning id`, [live.email, body.displayName]);
        if (!user) throw invitationError('ACCOUNT_EXISTS');
        await q.query('insert into app.password_credentials (user_id, phc) values ($1, $2)', [user.id, phc]);
        return user.id;
      });
      const kind = inv.require_mfa ? 'setup' : 'user';
      const activeOrgId = inv.kind === 'share' ? null : inv.org_id; // a share joins nothing
      const made = await sessions.create({ userId, amr: ['pwd'], kind, ip, userAgent, activeOrgId }, q);
      return { inv, userId, needsTotp: inv.require_mfa, made };
    });
    await throttle.recordSuccess({ userId: done.userId }); // a reopened account: no lock left from its old password
    return done;
  }

  /** An invitation whose places can no longer be given: the org's audit log says why, the person only that. */
  async function refusedAccept(err, { signedIn, principal, ip }) {
    if (err?.refused) {
      const { orgId, id, reason } = err.refused;
      await sys.system('auth', (q) => audit.write({ orgId, action: 'invitation.accept', outcome: 'denied',
        actorUserId: signedIn ? principal.userId : null, resourceType: 'invitation', resourceId: id, ip: ip ?? null,
        details: { reason } }, q));
    }
    throw err;
  }

  /**
   * @param {{ token: string, principal?: { kind: string, userId?: string, sessionId?: string },
   *   displayName?: string, password?: string, ip?: string, userAgent?: string }} input
   * @returns {Promise<{ orgId: string, next: 'done'|'mfa_setup', made: { token: string, session: object }|null }>}
   *   made: the new account's session (the route sets its cookie); null when already signed in
   */
  async function accept({ token, principal, displayName, password, ip, userAgent }) {
    await limited(`invite-open:${ipSubject(ip)}`, publicPerMinute, MINUTE);
    if (!isToken(token)) throw invitationError('TOKEN_INVALID');
    const tokenHash = hashOf(token);
    const signedIn = principal?.kind === 'user' && typeof principal.userId === 'string';
    const done = await (signedIn
      ? acceptSignedIn({ tokenHash, principal })
      : acceptNew({ tokenHash, displayName, password, ip, userAgent })).catch((err) => refusedAccept(err, { signedIn, principal, ip }));
    const isShare = done.inv.kind === 'share';
    if (signedIn && principal.sessionId && !isShare) await sessions.setActiveOrg(principal.sessionId, done.userId, done.inv.org_id);
    const kind = isShare ? 'share_invitation' : 'invitation';
    // In a system transaction: the person accepting has no request scope of the org yet (audit.js).
    await sys.system('auth', (q) => audit.write({ orgId: done.inv.org_id, action: `${kind}.accept`, actorUserId: done.userId,
      resourceType: kind, resourceId: done.inv.id, ip: ip ?? null, details: { newAccount: !signedIn } }, q));
    if (isShare) await shares.give(done.inv, done.userId);
    return Object.freeze({ orgId: isShare ? null : done.inv.org_id, next: done.needsTotp ? 'mfa_setup' : 'done', made: done.made ?? null });
  }

  return Object.freeze({ list, create, resend, revoke, show, accept });
}
