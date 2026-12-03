import {
  SignJWT,
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  importJWK,
  importPKCS8,
  type CryptoKey,
  type JWK,
  type JWTPayload,
} from 'jose';

/** Only ES256 (ECDSA P-256) is allowed: it is HSM-native in OCI Vault and Azure Key Vault (V4 §8). */
export const SIGNING_ALG = 'ES256' as const;

export interface SignOptions {
  issuer: string;
  audience: string | string[];
  subject: string;
  ttlSeconds: number;
  jwtId: string;
  /** Default `JWT`; service assertions use `suntek-assertion+jwt`. */
  type?: string;
}

/** Cloud-portable signer. Local, OCI Vault and Azure Key Vault adapters implement this. */
export interface ISigner {
  readonly kid: string;
  readonly alg: typeof SIGNING_ALG;
  sign(claims: JWTPayload, options: SignOptions): Promise<string>;
  publicJwk(): Promise<JWK>;
}

export const MAX_TOKEN_TTL_SECONDS = 15 * 60;

export class LocalEs256Signer implements ISigner {
  readonly alg = SIGNING_ALG;

  private constructor(
    readonly kid: string,
    private readonly privateKey: CryptoKey,
    private readonly publicKey: CryptoKey,
  ) {}

  /** Imports a PKCS#8 PEM P-256 private key. */
  static async fromPkcs8Pem(kid: string, pem: string): Promise<LocalEs256Signer> {
    assertKid(kid);
    const privateKey = await importPKCS8(pem, SIGNING_ALG, { extractable: true });
    const jwk = await exportJWK(privateKey);
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
      throw new Error('signing key must be EC P-256');
    }
    const pub: JWK = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, alg: SIGNING_ALG };
    const publicKey = (await importJWK(pub, SIGNING_ALG)) as CryptoKey;
    return new LocalEs256Signer(kid, privateKey, publicKey);
  }

  /** Generates an ephemeral key (tests and local development only). */
  static async generate(kid: string): Promise<{ signer: LocalEs256Signer; pkcs8Pem: string }> {
    assertKid(kid);
    const { privateKey, publicKey } = await generateKeyPair(SIGNING_ALG, { extractable: true });
    return {
      signer: new LocalEs256Signer(kid, privateKey, publicKey),
      pkcs8Pem: await exportPKCS8(privateKey),
    };
  }

  async sign(claims: JWTPayload, options: SignOptions): Promise<string> {
    if (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds <= 0) {
      throw new Error('ttlSeconds must be a positive integer');
    }
    if (options.ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
      throw new Error(`ttlSeconds exceeds ${MAX_TOKEN_TTL_SECONDS}`);
    }
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: SIGNING_ALG, kid: this.kid, typ: options.type ?? 'JWT' })
      .setIssuer(options.issuer)
      .setAudience(options.audience)
      .setSubject(options.subject)
      .setJti(options.jwtId)
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + options.ttlSeconds)
      .sign(this.privateKey);
  }

  async publicJwk(): Promise<JWK> {
    const jwk = await exportJWK(this.publicKey);
    return { ...jwk, kid: this.kid, alg: SIGNING_ALG, use: 'sig' };
  }
}

function assertKid(kid: string): void {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(kid)) throw new Error('invalid kid');
}
