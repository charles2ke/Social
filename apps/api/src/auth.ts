import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

/** Constant-time comparison that also hides the length of the expected secret. */
export function secretsMatch(presented: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Derives an independent key per purpose from one secret, so e.g. a session signature can never pass as an OAuth state. */
export function deriveKey(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "social-api", purpose, 32));
}

/** The credential in an `Authorization` header: a bearer token, or (for older clients) the bare value. */
export function presentedCredential(header: string | undefined): string | undefined {
  const value = header?.replace(/^Bearer\s+/i, "").trim();
  return value || undefined;
}

export type Session = { token: string; expiresAt: Date };

export type Sessions = {
  /** Issues an admin session, or a member's when `memberId` is given. */
  issue(now?: number, memberId?: string): Session;
  /** The session's expiry when `token` is a valid, unexpired and unrevoked session token. */
  verify(token: string, now?: number): Date | undefined;
  /** Who a valid session belongs to, decided in one read so that it cannot expire halfway. */
  holder(token: string, now?: number): { role: "admin" } | { role: "member"; memberId: string } | undefined;
  revoke(token: string, now?: number): void;
};

const PREFIX = "s2";
const MEMBER_PREFIX = "m2";

/**
 * Short-lived dashboard sessions, so a browser holds a token that expires on
 * its own rather than the admin token itself. A session is
 * `s2.<issuedAt>.<expiry>.<nonce>.<hmac>`, signed with a key derived from ADMIN_TOKEN:
 * rotating ADMIN_TOKEN ends every session. A team member's session starts with
 * `m2.<memberId>` instead of `s2`, and the signature covers it, so it can never
 * pass as an admin session. Signing out revokes one session in
 * this process (sessions are otherwise stateless, so a revocation is not seen
 * by other API instances).
 */
export function createSessions(adminToken: string, ttlMs: number): Sessions {
  const key = deriveKey(adminToken, "dashboard session v1");
  const revoked = new Map<string, number>();
  const sign = (payload: string) => createHmac("sha256", key).update(payload).digest("base64url");

  const parse = (token: string, now: number) => {
    const parts = token.split(".");
    const memberId = parts[0] === MEMBER_PREFIX ? parts.splice(1, 1)[0] : undefined;
    if (parts.length !== 5 || (parts[0] !== PREFIX && !memberId)) return undefined;
    const [, issued, expiry, nonce, signature] = parts as [string, string, string, string, string];
    if (!secretsMatch(signature, sign(token.slice(0, token.lastIndexOf("."))))) return undefined;
    const issuedAt = Number(issued);
    const originalExpiry = Number(expiry);
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(originalExpiry) || issuedAt > now || originalExpiry <= issuedAt) return undefined;
    const expiresAt = Math.min(originalExpiry, issuedAt + ttlMs);
    if (expiresAt <= now) return undefined;
    return revoked.has(nonce) ? undefined : { nonce, expiresAt, memberId };
  };

  return {
    issue(now = Date.now(), memberId) {
      const payload = `${memberId ? `${MEMBER_PREFIX}.${memberId}` : PREFIX}.${now}.${now + ttlMs}.${randomBytes(16).toString("base64url")}`;
      return { token: `${payload}.${sign(payload)}`, expiresAt: new Date(now + ttlMs) };
    },
    verify(token, now = Date.now()) {
      const session = parse(token, now);
      return session ? new Date(session.expiresAt) : undefined;
    },
    holder(token, now = Date.now()) {
      const session = parse(token, now);
      if (!session) return undefined;
      return session.memberId ? { role: "member", memberId: session.memberId } : { role: "admin" };
    },
    revoke(token, now = Date.now()) {
      const session = parse(token, now);
      for (const [nonce, expiresAt] of revoked) if (expiresAt <= now) revoked.delete(nonce);
      if (session) revoked.set(session.nonce, session.expiresAt);
    },
  };
}
