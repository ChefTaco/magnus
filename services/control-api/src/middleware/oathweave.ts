import { createHash } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { hasOathweavePermission, isServiceLink, uniqueOathweaveLink, watchStreamAuthorization } from '@hivemagnus/magnus-oathweave';
import { parseOathweaveLinks, type OathweaveIdentityLink } from '../config/oathweave.js';
import {
  configuredOathweaveServiceVerifier,
  configuredOathweaveVerifier,
  OATHWEAVE_STREAM_RECHECK_MS,
  oathweaveConfigured,
  type OathweaveIdentity,
  type OathweaveServiceIdentity,
} from './oathweave-verifier.js';
import type { AuthTokenPayload, UserRole } from '../types/index.js';

/** Grants the web terminal, only to a person whose account link is ADMIN. No other route reads it. */
export const OATHWEAVE_TERMINAL_PERMISSION = 'magnus:terminal';

/** The token proved who the caller is, but that person has no access to Magnus. */
export class OathweaveAccessDenied extends Error {}

/** The token permission a linked service identity needs for the Ardent bridge. */
export const OATHWEAVE_ARDENT_SERVICE_PERMISSION = 'magnus:ardent';

/** The token permission a linked HiveSkills registry executor needs for the /hiveskills routes. */
export const OATHWEAVE_HIVESKILLS_SERVICE_PERMISSION = 'magnus:hiveskills';

let parsedLinks: { raw: string; links: OathweaveIdentityLink[] } | undefined;

function identityLinks(raw: string): OathweaveIdentityLink[] {
  if (parsedLinks?.raw !== raw) parsedLinks = { raw, links: parseOathweaveLinks(raw) };
  return parsedLinks.links;
}

/**
 * Map a verified identity through its one explicit account link. The link's role
 * is a ceiling and the token's permissions grant within it, so neither alone
 * confers privilege. IAM role names and email addresses are never consulted.
 */
export function linkedMagnusIdentity(
  identity: OathweaveIdentity,
  raw = process.env['MAGNUS_OATHWEAVE_IDENTITIES_JSON'] ?? '[]',
): AuthTokenPayload {
  let links: OathweaveIdentityLink[];
  try {
    links = identityLinks(raw);
  } catch {
    throw new OathweaveAccessDenied('Identity links are unreadable');
  }
  // A token a service holds for a person is never a sign-in: only linkedMagnusDelegation accepts one.
  if (identity.actor) throw new OathweaveAccessDenied('A delegated token cannot sign a person in');
  const { link, role } = personLinkAndRole(links, identity);

  // `email` is an audit actor label across this server (often read as
  // `user.email ?? user.userId`, and `??` keeps a blank), so it must not be empty.
  return {
    userId: link.localUserId, email: link.localUserId, role, iat: identity.issuedAt, exp: identity.expiresAt,
    // The fleet gateway applies the same rule, and also requires recent identity verification.
    terminal: link.role === 'ADMIN' && hasOathweavePermission(identity, OATHWEAVE_TERMINAL_PERMISSION),
  };
}

/** A person's one link and the role it and the token's permissions grant together. Throws when either is missing. */
function personLinkAndRole(links: readonly OathweaveIdentityLink[], identity: OathweaveIdentity): { link: OathweaveIdentityLink; role: UserRole } {
  const link = uniqueOathweaveLink(links, identity.issuer, identity.subject);
  if (!link) throw new OathweaveAccessDenied('An explicit unique account link is required');
  if (isServiceLink(link)) throw new OathweaveAccessDenied('A service link cannot authenticate a person');
  if (link.role === 'ADMIN' && hasOathweavePermission(identity, 'magnus:admin')) return { link, role: 'ADMIN' };
  if (link.role !== 'VIEWER' && hasOathweavePermission(identity, 'magnus:operate')) return { link, role: 'OPERATOR' };
  if (hasOathweavePermission(identity, 'magnus:view')) return { link, role: 'VIEWER' };
  throw new OathweaveAccessDenied('Magnus permission required');
}

/**
 * Map a person's token that a service obtained by Oathweave token exchange. Oathweave signed the
 * person (`sub`), their current permissions and the client acting for them (`act`), so nothing
 * here is the caller's own claim. The acting client must have a unique ARDENT_SERVICE link on the
 * token's issuer, and the person their own link and a Magnus permission, exactly as when they
 * sign in themselves.
 *
 * The result is the service identity (its VIEWER role, confined to the Ardent bridge by
 * authentication) carrying the person and the role they hold. It is never a sign-in for the
 * person: no other route accepts it, and it never carries the terminal capability.
 */
export function linkedMagnusDelegation(
  identity: OathweaveIdentity,
  raw = process.env['MAGNUS_OATHWEAVE_IDENTITIES_JSON'] ?? '[]',
): AuthTokenPayload {
  if (!identity.actor) throw new OathweaveAccessDenied('Not a delegated token');
  let links: OathweaveIdentityLink[];
  try {
    links = identityLinks(raw);
  } catch {
    throw new OathweaveAccessDenied('Identity links are unreadable');
  }
  const serviceLink = uniqueOathweaveLink(links, identity.issuer, identity.actor.clientId);
  if (serviceLink?.role !== 'ARDENT_SERVICE') throw new OathweaveAccessDenied('The acting client has no unique Ardent service link');
  const { link, role } = personLinkAndRole(links, identity);
  const userId = `service:ardent:${serviceLink.localUserId}`;
  return { userId, email: userId, role: 'VIEWER', iat: identity.issuedAt, exp: identity.expiresAt,
    service: { kind: 'ardent', issuer: identity.issuer, clientId: identity.actor.clientId,
      person: { subject: identity.subject, localUserId: link.localUserId, role } } };
}

/**
 * Map a verified client-credentials token through its one explicit service link.
 * The link (role ARDENT_SERVICE, subject = client ID) and the token permission
 * magnus:ardent are both required. The result is never ADMIN or OPERATOR: its
 * VIEWER role carries no route by itself, and authentication confines it to the
 * Ardent bridge routes.
 */
export function linkedMagnusService(
  identity: OathweaveServiceIdentity,
  raw = process.env['MAGNUS_OATHWEAVE_IDENTITIES_JSON'] ?? '[]',
): AuthTokenPayload {
  let links: OathweaveIdentityLink[];
  try {
    links = identityLinks(raw);
  } catch {
    throw new OathweaveAccessDenied('Identity links are unreadable');
  }
  const link = uniqueOathweaveLink(links, identity.issuer, identity.clientId);
  if (link?.role !== 'ARDENT_SERVICE') throw new OathweaveAccessDenied('An explicit unique service link is required');
  if (!hasOathweavePermission(identity, OATHWEAVE_ARDENT_SERVICE_PERMISSION)) throw new OathweaveAccessDenied('Ardent service permission required');
  const userId = `service:ardent:${link.localUserId}`;
  return { userId, email: userId, role: 'VIEWER', iat: identity.issuedAt, exp: identity.expiresAt,
    service: { kind: 'ardent', issuer: identity.issuer, clientId: identity.clientId } };
}

/**
 * Deprecated, and read only when MAGNUS_ARDENT_ACTING_SUBJECT_HEADER=legacy: the person a linked
 * service names in the `x-acting-subject` header. The caller writes that header itself and the
 * person's token is not presented, so this proves nothing about the person; a service now presents
 * the person's own token from Oathweave token exchange instead (linkedMagnusDelegation).
 * The subject must have exactly one person link on the service's own issuer; a service link
 * never qualifies.
 */
export function actingOathweaveLink(
  issuer: string,
  subject: string,
  raw = process.env['MAGNUS_OATHWEAVE_IDENTITIES_JSON'] ?? '[]',
): OathweaveIdentityLink | undefined {
  if (!subject || subject.length > 256) return undefined;
  let links: OathweaveIdentityLink[];
  try { links = identityLinks(raw); } catch { return undefined; }
  const link = uniqueOathweaveLink(links, issuer, subject);
  return link && !isServiceLink(link) ? link : undefined;
}

/** A verified HiveSkills registry executor: the registry its service link names, and the client. */
export interface OathweaveHiveSkillsService {
  registryId: string;
  issuer: string;
  clientId: string;
  tokenId: string;
}

/**
 * Authenticate a HiveSkills registry executor's client-credentials token for the /hiveskills
 * routes. Undefined means the token is not an Oathweave token (Oathweave is off, or it is not an
 * RS256 JWT), so the caller may try the static executor credential. Any throw is final:
 * OathweaveAccessDenied for a verified client without a unique HIVESKILLS_SERVICE link or the
 * magnus:hiveskills permission, any other error for a token that is not a valid service token.
 * The link's localUserId names the registry, a key of MAGNUS_HIVESKILLS_DEPLOYMENTS_JSON.
 */
export async function oathweaveHiveSkillsService(
  token: string,
  raw = process.env['MAGNUS_OATHWEAVE_IDENTITIES_JSON'] ?? '[]',
): Promise<OathweaveHiveSkillsService | undefined> {
  if (!isOathweaveToken(token)) return undefined;
  // A person's token never reaches the executor routes, whatever its links.
  if (!isServiceToken(token)) throw new Error('A service token is required');
  const identity = await configuredOathweaveServiceVerifier()(token);
  let links: OathweaveIdentityLink[];
  try {
    links = identityLinks(raw);
  } catch {
    throw new OathweaveAccessDenied('Identity links are unreadable');
  }
  const link = uniqueOathweaveLink(links, identity.issuer, identity.clientId);
  if (link?.role !== 'HIVESKILLS_SERVICE') throw new OathweaveAccessDenied('An explicit unique HiveSkills service link is required');
  if (!hasOathweavePermission(identity, OATHWEAVE_HIVESKILLS_SERVICE_PERMISSION)) throw new OathweaveAccessDenied('HiveSkills executor permission required');
  return { registryId: link.localUserId, issuer: identity.issuer, clientId: identity.clientId, tokenId: identity.tokenId };
}

/** Routing only: the chosen verifier checks the signature and every claim. */
function isServiceToken(token: string): boolean {
  try {
    return decodeJwt(token)['actorType'] === 'SERVICE_ACCOUNT';
  } catch {
    return false;
  }
}

function isOathweaveToken(token: string): boolean {
  if (!oathweaveConfigured()) return false;
  try {
    return decodeProtectedHeader(token).alg === 'RS256';
  } catch {
    return false;
  }
}

/**
 * Authenticate an Oathweave bearer token. Undefined means the token is not this
 * verifier's to judge (Oathweave is off, or it is not an RS256 JWT). Any throw is
 * final: the caller must reject the request rather than try another verifier.
 */
export async function oathweaveAuthentication(token: string): Promise<AuthTokenPayload | undefined> {
  if (!isOathweaveToken(token)) return undefined;
  if (isServiceToken(token)) return linkedMagnusService(await configuredOathweaveServiceVerifier()(token));
  // A token from token exchange is verified like any person's token, then mapped as the service
  // acting for that person. The caller decides nothing here: the verified `act` claim does.
  const identity = await configuredOathweaveVerifier()(token, { delegated: true });
  return identity.actor ? linkedMagnusDelegation(identity) : linkedMagnusIdentity(identity);
}

/**
 * A stable rate-limit identity for a fully verified token, or undefined. A
 * service identity's starts with `service:`, so a limiter can give it its own budget. Rate
 * limiters run before route authentication, so they cannot read the context user
 * and must not trust an unverified `sub` a caller could rotate. The answer comes
 * from the same session cache authentication uses, so it adds no identity traffic.
 */
export async function oathweaveRateLimitSubject(token: string): Promise<string | undefined> {
  if (!isOathweaveToken(token)) return undefined;
  try {
    if (isServiceToken(token)) {
      const service = await configuredOathweaveServiceVerifier()(token);
      return `service:${createHash('sha256').update(JSON.stringify([service.issuer, service.clientId])).digest('hex')}`;
    }
    const identity = await configuredOathweaveVerifier()(token, { delegated: true });
    // A service's requests for a person count against the service's budget, as its own token's do.
    if (identity.actor) return `service:${createHash('sha256').update(JSON.stringify([identity.issuer, identity.actor.clientId])).digest('hex')}`;
    return createHash('sha256').update(JSON.stringify([identity.issuer, identity.subject])).digest('hex');
  } catch {
    return undefined;
  }
}

/** How often an open stream re-checks its token. See OATHWEAVE_SESSION_CACHE_TTL_MS. */
export { OATHWEAVE_STREAM_RECHECK_MS };

/**
 * Authentication runs once when a stream opens, so a long-lived stream would
 * otherwise outlive logout and token expiry. Calls onRevoked once the bearer
 * token stops authenticating; the browser reconnects with a fresh token.
 * Returns a function that stops watching. Other credentials are not watched.
 */
export function watchOathweaveStream(authorization: string | undefined, onRevoked: () => void): () => void {
  const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!isOathweaveToken(token)) return () => undefined;
  const watch = watchStreamAuthorization({
    // Every re-check verifies the token again, so this unverified expiry can only end a stream sooner.
    expiresAt: unverifiedExpiry(token),
    recheck: async () => {
      const user = await oathweaveAuthentication(token);
      if (!user) throw new Error('Oathweave authentication is no longer configured');
      return { expiresAt: user.exp };
    },
    onEnd: onRevoked,
    intervalMs: OATHWEAVE_STREAM_RECHECK_MS,
  });
  return () => watch.stop();
}

function unverifiedExpiry(token: string): number {
  try {
    const { exp } = decodeJwt(token);
    return typeof exp === 'number' && Number.isFinite(exp) ? exp : 0;
  } catch {
    return 0;
  }
}
