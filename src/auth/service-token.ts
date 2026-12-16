/**
 * service-token.ts: checks the token the Saada Hisaab POS server sends with every chat message.
 *
 *   Authorization: Bearer <jwt>
 *   header: { alg: "HS256", kid: "v1" }               kid picks the secret, so it can be changed later
 *   claims: iss "sadahisab-pos", aud "sadahisab-ai", sub <userId>, tid <tenantId>, jti <uuid>, iat, exp (iat + 60 s)
 *   signed with AI_SERVICE_SECRET (shared with the POS server, at least 32 characters)
 *
 * A token is used once (its jti is remembered until it expires) and lives at most 60 seconds, so a copied
 * token is useless. The user and business it names are then checked against our database (routes.ts).
 */
import { decodeProtectedHeader, errors, jwtVerify } from "jose";

export const SERVICE_TOKEN = {
  issuer: "sadahisab-pos",
  audience: "sadahisab-ai",
  /** The key id the POS server uses now. A new secret later = a new kid, added next to this one. */
  currentKid: "v1",
  maxLifetimeSeconds: 60,
  /** Allowed clock difference between the two servers. */
  clockToleranceSeconds: 5,
} as const;

export type ServiceTokenCheck =
  | { ok: true; userId: string; tenantId: string }
  | { ok: false; status: 401 | 503; error: string; reason: string };

const refuse = (reason: string, error = "Invalid token."): ServiceTokenCheck => ({ ok: false, status: 401, error, reason });

export class ServiceTokenVerifier {
  private readonly keys = new Map<string, Uint8Array>();
  /** Token ids already used, until they expire (each token is good for one request). */
  private readonly used = new Map<string, number>();

  /** secrets: kid -> secret, e.g. { v1: AI_SERVICE_SECRET }. Empty = POS tokens are not set up. */
  constructor(secrets: Record<string, string | undefined>) {
    for (const [kid, secret] of Object.entries(secrets)) if (secret) this.keys.set(kid, new TextEncoder().encode(secret));
  }

  get enabled(): boolean {
    return this.keys.size > 0;
  }

  /** Checks the Authorization header value. Never throws. */
  async verify(authorization: string | undefined): Promise<ServiceTokenCheck> {
    if (!this.enabled) {
      return { ok: false, status: 503, error: "Chat tokens are not set up on the AI service (AI_SERVICE_SECRET).", reason: "no secret" };
    }
    const token = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
    if (!token) return refuse("no bearer token", "Send the chat token as: Authorization: Bearer <token>.");

    let kid: string | undefined;
    try {
      kid = decodeProtectedHeader(token).kid;
    } catch {
      return refuse("not a JWT");
    }
    const key = kid ? this.keys.get(kid) : undefined;
    if (!key) return refuse(`unknown kid ${JSON.stringify(kid ?? null)}`);

    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(token, key, {
        algorithms: ["HS256"],
        issuer: SERVICE_TOKEN.issuer,
        audience: SERVICE_TOKEN.audience,
        clockTolerance: SERVICE_TOKEN.clockToleranceSeconds,
        requiredClaims: ["sub", "tid", "jti", "iat", "exp"],
      }));
    } catch (err) {
      if (err instanceof errors.JWTExpired) return refuse("expired", "Token expired.");
      if (err instanceof errors.JWTClaimValidationFailed) return refuse(`claim ${err.claim}: ${err.reason}`);
      return refuse(err instanceof errors.JWSSignatureVerificationFailed ? "bad signature" : `rejected: ${(err as Error).name}`);
    }

    const { sub, tid, jti, iat, exp } = payload as { sub: unknown; tid: unknown; jti: unknown; iat: number; exp: number };
    if (typeof sub !== "string" || !sub || typeof tid !== "string" || !tid || typeof jti !== "string" || !jti) {
      return refuse("sub, tid or jti is not a text value");
    }
    const now = Math.floor(Date.now() / 1000);
    if (iat > now + SERVICE_TOKEN.clockToleranceSeconds) return refuse("issued in the future");
    if (exp - iat > SERVICE_TOKEN.maxLifetimeSeconds) return refuse("lives longer than 60 seconds");

    // One request per token.
    for (const [id, until] of this.used) if (until + SERVICE_TOKEN.clockToleranceSeconds < now) this.used.delete(id);
    if (this.used.has(jti)) return refuse("already used", "Token already used.");
    this.used.set(jti, exp);

    return { ok: true, userId: sub, tenantId: tid };
  }
}
