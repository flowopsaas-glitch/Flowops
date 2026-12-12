import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, randomBytes, randomInt } from 'crypto';
import Redis from 'ioredis';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '@prisma/client';
import { REDIS_CLIENT } from '../redis/redis.module';

/**
 * Passwordless access to a customer's invoice list.
 *
 * The email address is an identifier, not a secret. A six-digit code is mailed
 * only to the address already on file for an invoice of that tenant. Everything
 * is keyed by (tenant, email), so a code or session for one tenant opens nothing
 * at another. State lives in Redis, as in OtpService, so codes and sessions expire
 * without a migration.
 */

export const INVOICE_CODE_TTL_MS = 10 * 60_000;
export const INVOICE_SESSION_TTL_MS = 15 * 60_000;
export const INVOICE_WINDOW_MS = 15 * 60_000;
export const INVOICE_MAX_CODE_REQUESTS = 5;
export const INVOICE_MAX_WRONG_GUESSES = 5;
export const INVOICE_SESSION_HEADER = 'x-invoice-session';

const CODE_LENGTH = 6;
/** Candidate rows read before the exact-match check. */
export const CANDIDATE_LIMIT = 200;

/** Same wording and status whether or not the address is on file. */
export const INVOICE_CODE_REQUEST_RESPONSE = Object.freeze({
  success: true,
  message:
    'If this email address has invoices with us, a verification code has been sent to the address on file. The code expires in 10 minutes.',
});

// Counts code requests for this (tenant, email) within the window. The counter is
// incremented on every request, so it cannot be reset by asking for a new code.
const INCREMENT_WINDOWED_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return n
`;

// Atomic check of one code. KEYS: code, failures, session. ARGV: code hash,
// max wrong guesses, window ms, session JSON, session TTL ms. Returns {outcome, value}:
//   1  correct: the session is written and the code deleted in one step (single use).
//      If the session write fails, the script fails as a whole and the code stays usable.
//   0  not correct (value = failures so far). A wrong code and no code take this same path,
//      with the same counting, so the reply cannot show whether a code was ever sent.
//  -2  locked by too many wrong guesses in this window
// A stored value is "<64-hex hash>.<issuance id>". Only the hash is compared here.
// The failure counter is not touched by a new code request, so resending
// does not reset it.
export const VERIFY_CODE_SCRIPT = `
local fails = tonumber(redis.call('GET', KEYS[2]) or '0')
if fails >= tonumber(ARGV[2]) then return {-2, fails} end
local stored = redis.call('GET', KEYS[1])
if stored and string.sub(stored, 1, 64) == ARGV[1] then
  redis.call('SET', KEYS[3], ARGV[4], 'PX', ARGV[5])
  redis.call('DEL', KEYS[1])
  redis.call('DEL', KEYS[2])
  return {1, fails}
end
local n = redis.call('INCR', KEYS[2])
if n == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[3]) end
if n >= tonumber(ARGV[2]) then redis.call('DEL', KEYS[1]) end
return {0, n}
`;

export type InvoiceAccessSession = { companyId: string; email: string };

/**
 * Exact address equality, case-insensitive. Prisma's `mode: 'insensitive'` runs as
 * ILIKE on PostgreSQL, where `_` and `%` are wildcards, so a database match is only a
 * candidate. Callers confirm it with this check before they release anything.
 */
export function sameAddress(stored: unknown, email: string): boolean {
  return typeof stored === 'string' && stored.trim().toLowerCase() === email.trim().toLowerCase();
}

/**
 * Ids of this tenant's invoices whose stored address is `email`, ignoring case and surrounding
 * spaces, newest first, at most CANDIDATE_LIMIT.
 *
 * Raw SQL on purpose. Prisma's insensitive `equals` compiles to ILIKE, where `_` and `%` are
 * wildcards: it matches other addresses, and those rows can push the real one past the limit.
 * lower(trim()) compares the two strings literally, the same way sameAddress() does.
 */
export async function invoiceIdsForAddress(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  companyId: string,
  email: string,
): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "invoices"
    WHERE "companyId" = ${companyId}
      AND lower(trim("clientEmail")) = lower(trim(${email}))
    ORDER BY "createdAt" DESC
    LIMIT ${CANDIDATE_LIMIT}`;
  return rows.map((r) => r.id);
}

@Injectable()
export class InvoiceAccessService {
  private readonly logger = new Logger(InvoiceAccessService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly email: EmailService,
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private normalizeEmail(rawEmail: unknown): string {
    const email = String(rawEmail ?? '').trim().toLowerCase();
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BadRequestException('A valid email address is required.');
    }
    return email;
  }

  private hmacSecret(): Buffer {
    const secret = this.config.get<string>('OTP_HMAC_SECRET') || this.config.get<string>('JWT_SECRET');
    if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
      throw new ServiceUnavailableException('Invoice access is not configured.');
    }
    // Domain-separated from the login OTP key and from the signing key.
    return createHmac('sha256', secret).update('flowops:invoice-access-key:v1').digest();
  }

  private subjectHash(companyId: string, email: string): string {
    return createHash('sha256').update(`invoice-access\0${companyId}\0${email}`).digest('hex');
  }

  private codeHash(companyId: string, email: string, code: string): string {
    return createHmac('sha256', this.hmacSecret())
      .update(`invoice-code\0${companyId}\0${email}\0${code}`)
      .digest('hex');
  }

  private keys(companyId: string, email: string) {
    const hash = this.subjectHash(companyId, email);
    return {
      code: `flowops:invoice-access:v1:code:${hash}`,
      fails: `flowops:invoice-access:v1:fails:${hash}`,
      sends: `flowops:invoice-access:v1:sends:${hash}`,
    };
  }

  private generateCode(): string {
    return randomInt(0, 1_000_000).toString().padStart(CODE_LENGTH, '0');
  }

  private maskEmail(email: string): string {
    const [local, domain] = email.split('@');
    return `${local.slice(0, 2)}***@${domain}`;
  }

  /**
   * The address on file for this tenant, or null. Runs in every request path.
   * Database rows are candidates only; sameAddress() makes the final decision.
   * If an address has more than the candidate limit of wildcard matches, its own
   * invoice can be missed. That fails closed: no code is sent.
   */
  private async registeredContact(companyId: string, email: string): Promise<string | null> {
    // A helper called from request code uses `scoped`; `withTenant` is for the outermost point.
    const rows = await this.prisma.scoped(companyId, undefined, async (db) => {
      const ids = await invoiceIdsForAddress(db, companyId, email);
      if (ids.length === 0) return [];
      return db.invoice.findMany({
        where: { companyId, id: { in: ids } },
        select: { clientEmail: true },
        orderBy: { createdAt: 'desc' },
      });
    });
    const match = rows.map((r) => r.clientEmail).find((v) => sameAddress(v, email));
    return typeof match === 'string' ? match.trim() : null;
  }

  /**
   * Sends the code in the background. A failed send is logged and the code is kept. A customer
   * who never received it waits out the ten-minute life of the code, and it is not replaced
   * while it is live: a second code would make a late delivery of the first one fail, and it
   * would tell a caller that the address is on file. Keeping the code on failure also gives an
   * unknown address and a registered one the same state, so the reply cannot reveal which.
   */
  private async deliver(to: string, code: string): Promise<void> {
    try {
      const sent = await this.email.send({
        to,
        sensitive: true,
        subject: 'Your FlowOps invoice verification code',
        text: `Your verification code to view your invoices is: ${code}\n\nIt expires in 10 minutes and can be used once. If you did not ask for this, ignore this email.`,
        html: `<p>Your verification code to view your invoices is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>It expires in 10 minutes and can be used once. If you did not ask for this, ignore this email.</p>`,
      });
      if (!sent) this.logger.warn(`Invoice access code not delivered to ${this.maskEmail(to)}`);
    } catch (error: any) {
      this.logger.error(`Invoice access code delivery failed: ${error?.message ?? 'unknown error'}`);
    }
  }

  /**
   * Issues a code. The response, the database read and the Redis writes are the
   * same whether or not the address is on file. Only the background send differs.
   */
  async requestCode(companyId: string, rawEmail: unknown): Promise<typeof INVOICE_CODE_REQUEST_RESPONSE> {
    const email = this.normalizeEmail(rawEmail);
    // Checked before any account lookup, so the answer is the same for every address.
    // Without a provider nothing can be sent, and a generic success would leave the
    // customer waiting for a code that never comes.
    if (!this.email.isConfigured) {
      throw new ServiceUnavailableException(
        'Email verification is not available right now. Please contact the company that issued your invoice.',
      );
    }
    const { code: codeKey, sends: sendsKey } = this.keys(companyId, email);

    let count: number;
    try {
      count = Number(await this.redis.eval(INCREMENT_WINDOWED_SCRIPT, 1, sendsKey, INVOICE_WINDOW_MS));
    } catch (error: any) {
      this.logger.error(`Invoice access store unavailable: ${error?.message ?? 'unknown error'}`);
      throw new ServiceUnavailableException('Verification is temporarily unavailable. Please try again.');
    }

    // Over the limit: no new code and no send. Same response, so the limit reveals nothing.
    if (count > INVOICE_MAX_CODE_REQUESTS) return INVOICE_CODE_REQUEST_RESPONSE;

    const contact = await this.registeredContact(companyId, email);

    // A live code is kept. While one is valid, a new request neither replaces it nor
    // sends another, so a third party who knows the address cannot cut off a customer
    // who is about to type the code they were sent. The request is still counted above.
    // SET NX makes the check and the write one atomic step, so two concurrent requests
    // cannot both send. The answer is the same either way, so the customer cannot tell
    // that a code was already live.
    const code = this.generateCode();
    // The issuance id keeps two issuances apart even when a later code hashes the same.
    const issued = `${this.codeHash(companyId, email, code)}.${randomBytes(16).toString('hex')}`;
    let written: string | null;
    try {
      written = await this.redis.set(codeKey, issued, 'PX', INVOICE_CODE_TTL_MS, 'NX');
    } catch (error: any) {
      this.logger.error(`Invoice access store unavailable: ${error?.message ?? 'unknown error'}`);
      throw new ServiceUnavailableException('Verification is temporarily unavailable. Please try again.');
    }
    if (written !== 'OK') return INVOICE_CODE_REQUEST_RESPONSE;

    // Not awaited: the send must not add latency that reveals whether the address is on file.
    if (contact) void this.deliver(contact, code);
    return INVOICE_CODE_REQUEST_RESPONSE;
  }

  /** Checks a code and, when it is right, issues a 15-minute session token. */
  async verifyCode(
    companyId: string,
    rawEmail: unknown,
    rawCode: unknown,
  ): Promise<{ verified: true; sessionToken: string; expiresInSeconds: number }> {
    const email = this.normalizeEmail(rawEmail);
    const code = String(rawCode ?? '').trim();
    if (!new RegExp(`^\\d{${CODE_LENGTH}}$`).test(code)) {
      throw new BadRequestException(`Enter the ${CODE_LENGTH}-digit verification code.`);
    }

    const { code: codeKey, fails: failsKey } = this.keys(companyId, email);
    const sessionToken = randomBytes(32).toString('base64url');
    const session: InvoiceAccessSession = { companyId, email };
    let result: unknown;
    try {
      result = await this.redis.eval(
        VERIFY_CODE_SCRIPT,
        3,
        codeKey,
        failsKey,
        this.sessionKey(sessionToken),
        this.codeHash(companyId, email, code),
        INVOICE_MAX_WRONG_GUESSES,
        INVOICE_WINDOW_MS,
        JSON.stringify(session),
        INVOICE_SESSION_TTL_MS,
      );
    } catch (error: any) {
      this.logger.error(`Invoice access store unavailable: ${error?.message ?? 'unknown error'}`);
      throw new ServiceUnavailableException('Verification is temporarily unavailable. Please try again.');
    }

    const outcome = Array.isArray(result) ? Number(result[0]) : Number(result);
    const value = Array.isArray(result) ? Number(result[1]) : 0;

    if (outcome === 1) {
      return { verified: true, sessionToken, expiresInSeconds: INVOICE_SESSION_TTL_MS / 1000 };
    }
    if (outcome === -2) {
      throw new HttpException(
        'Too many incorrect attempts. Please try again in 15 minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (outcome === 0) {
      // Also covers an expired or never-sent code, so the reply does not reveal which.
      throw new BadRequestException(
        `Incorrect or expired code. ${Math.max(0, INVOICE_MAX_WRONG_GUESSES - value)} attempts remaining.`,
      );
    }
    throw new ServiceUnavailableException('Verification is temporarily unavailable. Please try again.');
  }

  private sessionKey(token: string): string {
    return `flowops:invoice-access:v1:session:${createHash('sha256').update(token).digest('hex')}`;
  }

  /** Resolves a session header to its tenant and email. Only the tenant in the URL is accepted. */
  async resolveSession(companyId: string, token: unknown): Promise<InvoiceAccessSession> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 128) {
      throw new UnauthorizedException('Verify your email address to view invoices.');
    }
    let raw: string | null;
    try {
      raw = await this.redis.get(this.sessionKey(token));
    } catch (error: any) {
      this.logger.error(`Invoice access store unavailable: ${error?.message ?? 'unknown error'}`);
      throw new ServiceUnavailableException('Verification is temporarily unavailable. Please try again.');
    }
    if (!raw) throw new UnauthorizedException('Your session has expired. Please verify again.');
    const session = JSON.parse(raw) as InvoiceAccessSession;
    if (session.companyId !== companyId) {
      throw new UnauthorizedException('Your session has expired. Please verify again.');
    }
    return session;
  }
}
