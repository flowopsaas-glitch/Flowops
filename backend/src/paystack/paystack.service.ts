import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  Optional,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import axios from 'axios';
import { v4 as uuid } from 'uuid';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';

const PAYSTACK_BASE = 'https://api.paystack.co';

/**
 * Paystack's published webhook source addresses. The same three serve test and live. They are the
 * allowlist when PAYSTACK_WEBHOOK_IPS is not set, so an unset variable no longer means "accept any
 * address". Set the variable to override them (for example, if Paystack publishes new addresses).
 */
export const PAYSTACK_WEBHOOK_SOURCE_IPS: readonly string[] = ['52.31.139.75', '52.49.173.169', '52.214.14.220'];

/**
 * Price in ZAR of each subscription plan, as initializeSubscriptionCheckout charges it. A plan activates
 * only for a payment recorded at this price. Keep it in step with that method's planMap.
 */
export const SUBSCRIPTION_PLAN_PRICE_ZAR: Record<string, number> = {
  'PLN_l3kobthzahnkpf3': 19999,
  'PLN_9at9kn2ra8jtae0': 250000,
};

@Injectable()
export class PaystackService {
  private readonly logger = new Logger(PaystackService.name);
  private readonly secretKey: string;
  private readonly webhookIps: string[];

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {
    this.secretKey = config.get<string>('PAYSTACK_SECRET_KEY', '');
    const configured = config
      .get<string>('PAYSTACK_WEBHOOK_IPS', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    this.webhookIps = configured.length ? configured : [...PAYSTACK_WEBHOOK_SOURCE_IPS];
  }

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  private get headers() {
    return {
      Authorization: `Bearer ${this.secretKey}`,
      'Content-Type': 'application/json',
    };
  }

  // ── Initialize payment ────────────────────────────────────────────────

  async initializePayment(params: {
    email: string;
    amount: number;          // in smallest currency unit (kobo/cents)
    companyId: string;
    invoiceId?: string;
    description?: string;
    callbackUrl?: string;
    metadata?: Record<string, any>;
  }) {
    if (!this.secretKey) {
      return {
        configured: false,
        message:
          'Paystack is not configured. ' +
          'For now, approve payments manually: POST /invoices/:id/mark-paid. ' +
          'To enable Paystack add PAYSTACK_SECRET_KEY to your .env.',
      };
    }

    const reference = `FO-${uuid().split('-')[0].toUpperCase()}`;

    const payload = {
      email: params.email,
      amount: Math.round(params.amount),
      reference,
      callback_url: params.callbackUrl,
      metadata: {
        ...params.metadata,
        companyId: params.companyId,
        invoiceId: params.invoiceId,
        custom_fields: [
          { display_name: 'Company', variable_name: 'companyId', value: params.companyId },
        ],
      },
    };

    const { data } = await axios.post(`${PAYSTACK_BASE}/transaction/initialize`, payload, {
      headers: this.headers,
    });

    if (!data.status) throw new BadRequestException(data.message);

    // Save pending payment record
    await this.prisma.withTenant(params.companyId, (tx) =>
      tx.payment.create({
        data: {
          reference,
          amount: params.amount / 100, // store in ZAR
          currency: 'ZAR',
          description: params.description,
          invoiceId: params.invoiceId,
          customerEmail: params.email,
          companyId: params.companyId,
          status: 'PENDING',
        },
      }),
    );

    return {
      reference,
      authorizationUrl: data.data.authorization_url,
      accessCode: data.data.access_code,
    };
  }

  // ── Verify payment ────────────────────────────────────────────────────

  /**
   * Verify a payment and, on success, mark it and its linked invoice paid.
   *
   * THREE DEFECTS FIXED HERE. The webhook path (`handleChargeSuccess`) already
   * handled two of them; only this HTTP path did not, which is why the bug
   * survived review — the idempotency logic existed in the file, two hundred
   * lines away, and looked like it covered the feature.
   *
   *   1. NO TENANT SCOPE. This took only `reference` and filtered on it alone.
   *      `reference` is @unique, so it always resolves to exactly one row —
   *      just not necessarily the caller's. A COMPANY_ADMIN could verify a
   *      payment belonging to another tenant and flip THAT tenant's invoice to
   *      PAID. Every sibling method here threads `u.companyId`
   *      (`initializePayment` writes it, `getPayments` filters on it); this one
   *      did not. `companyId` is REQUIRED, not optional: an optional tenant
   *      filter is one somebody forgets to pass, and the failure is silent.
   *
   *   2. NOT IDEMPOTENT. Every call rewrote `paidAt: new Date()`. This is a GET
   *      endpoint the browser hits on the Paystack callback, so repeat calls
   *      are the normal case, and each one moved the recorded payment time
   *      forward — turning "when the customer paid" into "when we last asked".
   *      Disbursement aging reads `paidAt`, so the corruption reached reporting.
   *      `handleChargeSuccess` skips when the payment is already SUCCESS; this
   *      did not.
   *
   *   3. NO STATUS GUARD. The invoice was set to PAID unconditionally, so a
   *      CANCELLED invoice could be resurrected by a late verification, and an
   *      already-PAID one had its `paidAt` rewritten.
   */
  /**
   * The plan a charge is for, from Paystack's record of the plan the transaction was initialized with.
   * Only initializeSubscriptionCheckout sets a plan, so this is server-side state. tx.metadata is not
   * read here: the generic initializer passes caller metadata through, so a planCode in it is an
   * assertion by the caller, not a plan.
   */
  private subscriptionPlanOf(tx: any): string | undefined {
    const code = tx?.plan?.plan_code;
    return typeof code === 'string' && code.length > 0 ? code : undefined;
  }

  /**
   * A plan activates only for a payment recorded at that plan's price. A mismatch means the payment is
   * not the checkout that set the plan, so nothing is written for it.
   */
  private planPriceMatches(planCode: string, payment: { amount: number }): boolean {
    return SUBSCRIPTION_PLAN_PRICE_ZAR[planCode] === Number(payment.amount);
  }

  async verifyPayment(reference: string, companyId: string) {
    const { data } = await axios.get(
      `${PAYSTACK_BASE}/transaction/verify/${reference}`,
      { headers: this.headers },
    );

    if (!data.status) throw new BadRequestException(data.message);

    const tx = data.data;
    const success = tx.status === 'success';

    // A plan charge is settled only by settleSubscriptionCharge, which marks it SUCCESS and
    // activates the company in one transaction. Marking it here would leave a SUCCESS row that
    // no later callback can activate.
    if (success && this.planFieldsFor(this.subscriptionPlanOf(tx))) {
      const settled: any = await this.settleSubscriptionCharge(reference, companyId, tx);
      return { reference, status: tx.status, amount: tx.amount / 100, paid: settled.success === true };
    }

    if (success) {
      await this.prisma.withTenant(companyId, async (txDb) => {
        const payment = await txDb.payment.findFirst({
          where: { reference, companyId },
          select: { id: true, status: true, invoiceId: true, companyId: true, amount: true, currency: true },
        });
        if (!payment) {
          // Fail closed. A reference that does not belong to this company is
          // indistinguishable here from one that does not exist, and answering
          // "not found" leaks nothing either way.
          throw new NotFoundException(
            `No payment with reference ${reference} for this company.`,
          );
        }

        // The amount and currency Paystack charged must be the ones this payment was created with.
        // Paystack's status alone says the charge succeeded, not that it was for this invoice.
        // A mismatch is refused before any write, so the payment keeps its current status (for example
        // SUCCESS, FAILED or PENDING) and the error is logged for review.
        if (!this.chargeMatchesPayment(tx, payment)) {
          this.logger.error(
            `verify for ${reference} returned ${tx.amount} ${tx.currency ?? '?'} against ` +
              `${payment.amount} ${payment.currency}. Not marked paid; needs review.`,
          );
          throw new ConflictException('The amount paid does not match this payment. Its status has not been changed.');
        }

        // Cheap early-out: an already-SUCCESS payment needs no write at all.
        // The write itself is still a conditional one, not the plain update this
        // used to be. The guard above only reads, so two callback deliveries
        // arriving together both saw PENDING and both wrote - and the one that
        // lost the race still moved paidAt. Now the loser matches nothing, and
        // only the write that actually moves the row stamps the time.
        if (payment.status !== 'SUCCESS') {
          await txDb.payment.updateMany({
            where: { id: payment.id, companyId, status: { not: 'SUCCESS' } },
            data: {
              status: 'SUCCESS',
              paystackReference: tx.reference,
              paystackChannel: tx.channel,
              customerEmail: tx.customer?.email,
              customerName: tx.customer?.name,
              paidAt: new Date(),
            },
          });
        }

        // Mark the linked invoice paid — but never resurrect a CANCELLED one,
        // and never rewrite paidAt on one that is already PAID.
        if (payment.invoiceId) {
          await txDb.invoice.updateMany({
            where: {
              id: payment.invoiceId,
              companyId: payment.companyId,
              status: { notIn: ['PAID', 'CANCELLED'] },
            },
            data: { status: 'PAID', paidAt: new Date() },
          });
        }
      });
    }

    return { reference, status: tx.status, amount: tx.amount / 100, paid: success };
  }

  // ── Webhook ───────────────────────────────────────────────────────────

  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
    if (!this.secretKey) return false;
    const hash = createHmac('sha512', this.secretKey).update(rawBody).digest('hex');
    try {
      return timingSafeEqual(Buffer.from(hash), Buffer.from(signature ?? ''));
    } catch {
      return false;
    }
  }

  /**
   * Fail closed. The list is never empty (it defaults to Paystack's published addresses), so a
   * caller outside it is refused before the signature is even looked at. The signature is still
   * required, so a source address alone does not authenticate an event.
   */
  verifyWebhookIp(ip: string): boolean {
    return !!ip && this.webhookIps.includes(ip);
  }

  async handleWebhookEvent(event: string, data: any, rawPayload: any) {
    this.logger.log(`Paystack webhook: ${event}`);

    switch (event) {
      case 'charge.success':
        await this.handleChargeSuccess(data);
        break;

      case 'charge.failed':
        // Idempotent + safe: never downgrade an already-SUCCESS payment to
        // FAILED (a late/replayed failed event must not clobber a real success).
        await this.platform.payment.updateMany({
          where: { reference: data.reference, status: { not: 'SUCCESS' } },
          data: { status: 'FAILED', webhookPayload: rawPayload },
        });
        break;

      case 'subscription.create':
        this.logger.log(`Subscription created: ${data.subscription_code}`);
        // Promote the company's plan based on Paystack plan code
        await this.handleSubscriptionCreated(data);
        break;

      case 'subscription.not_renew':
        this.logger.log(`Subscription cancelled: ${data.subscription_code}`);
        break;

      case 'invoice.payment_failed':
        this.logger.warn(`Invoice payment failed: ${data.reference}`);
        break;

      default:
        this.logger.debug(`Unhandled Paystack event: ${event}`);
    }
  }

  private async handleChargeSuccess(tx: any) {
    const reference = tx.reference;

    // IDEMPOTENCY: Paystack can deliver charge.success more than once (retries
    // / replays). If the payment is already SUCCESS we've processed it — skip
    // re-marking the invoice and (below) re-promoting the plan.
    const existing = await this.platform.payment.findFirst({
      where: { reference },
      select: { id: true, status: true, invoiceId: true, companyId: true, amount: true, currency: true },
    });
    if (existing?.status === 'SUCCESS') {
      this.logger.log(`charge.success for ${reference} already processed — skipping (idempotent).`);
      return;
    }

    // The amount and currency Paystack charged must be the ones we asked for. A signed event proves
    // Paystack sent it, not that the money matches the invoice or plan. Payment.amount is in ZAR;
    // Paystack sends the smallest unit. A mismatch is left PENDING for review, not marked paid.
    if (existing && !this.chargeMatchesPayment(tx, existing)) {
      this.logger.error(
        `charge.success for ${reference} does not match the payment (amount ${tx.amount} ${tx.currency ?? '?'} ` +
          `against ${existing.amount} ${existing.currency}). Not marked paid; needs review.`,
      );
      return;
    }

    // CLAIM the transition rather than just checking it. Paystack delivers
    // charge.success at-least-once and can do so concurrently, so two
    // webhooks can both reach this point having seen a PENDING payment.
    // Every write below is individually idempotent (fixed status, fixed
    // plan), so the damage is not a double credit — it is that the second
    // writer overwrites `paidAt` with a LATER timestamp, so the recorded
    // time of payment stops being the time of payment, and a promote/
    // notification runs twice for the same charge.
    //
    // Making the status change conditional turns the whole handler into
    // exactly-once: whichever writer flips PENDING -> SUCCESS wins, and the
    // loser gets count 0 and stops before touching paidAt.
    // The claim and the plan activation commit together. A crash between them cannot leave a
    // SUCCESS payment whose company was never activated, because later deliveries would skip it.
    const planCode = this.subscriptionPlanOf(tx);
    // A plan activates only at the price it was recorded at. A mismatch is left PENDING for review.
    if (planCode && this.planFieldsFor(planCode) && existing && !this.planPriceMatches(planCode, existing)) {
      this.logger.error(`charge.success for ${reference}: plan ${planCode} does not match the recorded price. Not marked paid; needs review.`);
      return;
    }
    const { claimed, payment } = await this.platform.$transaction(async (db) => {
      const claim = await db.payment.updateMany({
        where: { reference, status: { not: 'SUCCESS' } },
        data: {
          status: 'SUCCESS',
          paystackReference: reference,
          paystackChannel: tx.channel,
          customerEmail: tx.customer?.email,
          paidAt: new Date(),
          ...(this.planFieldsFor(planCode) ? { activatedAt: new Date() } : {}),
        },
      });
      if (claim.count === 0) return { claimed: false, payment: null };

      const row = await db.payment.findFirst({ where: { reference } });
      // Only a charge for a known platform plan activates a company. A customer's invoice payment
      // must not reactivate the company that issued the invoice.
      if (row?.companyId && this.planFieldsFor(planCode)) {
        await this.activateCompany(db, row.companyId, planCode, true);
      }
      return { claimed: true, payment: row };
    });
    if (!claimed) {
      this.logger.log(
        `charge.success for ${reference} won by a concurrent delivery — skipping (idempotent).`,
      );
      return;
    }

    if (payment?.invoiceId) {
      await this.prisma.withTenant(payment.companyId, (txDb) =>
        txDb.invoice.update({
          where: { id: payment.invoiceId! },
          data: { status: 'PAID', paidAt: new Date() },
        }),
      );
      this.logger.log(`Invoice ${payment.invoiceId} marked PAID via webhook`);
    }
  }

  /** True when the charge is for the amount and currency the payment was created with. */
  private chargeMatchesPayment(
    tx: { amount?: unknown; currency?: unknown },
    payment: { amount: number; currency: string | null },
  ): boolean {
    const paidUnits = Number(tx.amount);
    const expectedUnits = Math.round(Number(payment.amount) * 100);
    const currencyOk = String(tx.currency ?? 'ZAR').toUpperCase() === String(payment.currency ?? 'ZAR').toUpperCase();
    return Number.isInteger(paidUnits) && paidUnits === expectedUnits && currencyOk;
  }

  private async handleSubscriptionCreated(data: any) {
    const planCode = data.plan?.plan_code as string | undefined;
    const email    = data.customer?.email as string | undefined;
    if (!planCode || !email) return;

    // Resolve the company from OUR OWN trusted records, not a bare email match.
    // The subscription checkout recorded a Payment carrying the authenticated
    // companyId (customerEmail + companyId). Matching on that is tenant-safe.
    // A raw company.findFirst({ email }) was a cross-tenant hazard: a shared or
    // spoofed company email could promote the wrong tenant's plan.
    const emailLower = email.toLowerCase();
    // The newest payment for an address is not proof of whose subscription this is: any company can
    // open a checkout with another company's address. So the lookup asks which companies paid with
    // this address. Two or more is ambiguous, and nothing changes; the case is reconciled by hand.
    // A persisted subscription-to-company binding would remove the ambiguity entirely (follow-up).
    const claimants = await this.platform.payment.findMany({
      where: { customerEmail: emailLower },
      distinct: ['companyId'],
      orderBy: { createdAt: 'desc' },
      select: { companyId: true },
      take: 2,
    });
    if (!this.planFieldsFor(planCode)) {
      this.logger.warn(`subscription.create for ${emailLower} carries an unknown plan code — no change made.`);
      return;
    }
    if (claimants.length > 1) {
      this.logger.warn(
        `subscription.create for ${emailLower}: more than one company paid with this address. No change made; reconcile by hand.`,
      );
      return;
    }
    if (claimants[0]?.companyId) {
      await this.activateCompany(this.platform, claimants[0].companyId, planCode, true);
      return;
    }

    // Fallback: only promote by company email when it maps to EXACTLY ONE
    // company (no ambiguity). If multiple companies share the email, refuse
    // rather than risk promoting the wrong tenant.
    const matches = await this.platform.company.findMany({
      where: { email: emailLower },
      select: { id: true },
      take: 2,
    });
    if (matches.length === 1) {
      await this.activateCompany(this.platform, matches[0].id, planCode, true);
    } else {
      this.logger.warn(
        `subscription.create for ${emailLower}: ${matches.length} company matches and no prior payment — skipping plan promotion to avoid cross-tenant upgrade.`,
      );
    }
  }

  /** The company fields a Paystack plan code sets. Undefined for a code we do not map. */
  private planFieldsFor(planCode: string | undefined): { plan: string; trialEndsAt: null } | undefined {
    const planMap: Record<string, string> = {
      'PLN_l3kobthzahnkpf3': 'professional',
      'PLN_9at9kn2ra8jtae0': 'enterprise',
    };
    const plan = planCode ? planMap[planCode] : undefined;
    // Clearing the trial: the company is now on a paid plan.
    return plan ? { plan, trialEndsAt: null } : undefined;
  }

  /**
   * Makes a paid subscription effective: the plan, and the active flag when a lapsed trial
   * suspended the company. One write, so the two are applied together or not at all.
   * `db` is the caller's client; pass the transaction client when the payment claim is in one.
   */
  private async activateCompany(
    db: Pick<PrismaClient, 'company'>,
    companyId: string,
    planCode: string | undefined,
    reactivate: boolean,
  ): Promise<void> {
    const planFields = this.planFieldsFor(planCode);
    const data = { ...(planFields ?? {}), ...(reactivate ? { isActive: true } : {}) };
    if (Object.keys(data).length === 0) return;
    await db.company.update({ where: { id: companyId }, data });
    this.logger.log(`Company ${companyId} activated${planFields ? ` on plan '${planFields.plan}'` : ''} via paid subscription`);
  }

  // ── Subscription checkout (first payment → creates recurring subscription) ──

  /**
   * Initialize a Paystack transaction that ALSO creates a subscription.
   *
   * How it works with Paystack:
   *   1. We call POST /transaction/initialize with a `plan` code in the body
   *   2. Paystack shows the customer a checkout page
   *   3. On successful first charge → Paystack auto-creates a subscription
   *   4. We get a `charge.success` webhook + `subscription.create` webhook
   *   5. Both activate the company on its plan via activateCompany()
   *
   * This is the correct flow for NEW subscribers who don't yet have an
   * authorization code (card on file). For existing subscribers who want
   * to change plans, use createSubscription() with their authorization.
   */
  async initializeSubscriptionCheckout(params: {
    email: string;
    companyId: string;
    planCode: string;        // e.g. 'PLN_l3kobthzahnkpf3'
    callbackUrl?: string;    // where Paystack redirects after payment
  }) {
    if (!this.secretKey) {
      return {
        configured: false,
        message:
          'Paystack is not configured. ' +
          'Set PAYSTACK_SECRET_KEY in your environment to enable payments. ' +
          'Contact support@flowop.work for manual activation.',
      };
    }

    const reference = `FO-SUB-${uuid().split('-')[0].toUpperCase()}`;

    // Map plan code to internal name + price for the Payment record
    const planMap: Record<string, { name: string; amountZar: number }> = {
      'PLN_l3kobthzahnkpf3': { name: 'professional', amountZar: 19999 },
      // Repriced 2026-11-10. The Paystack plan object must carry the same amount in the
      // dashboard, or the subscription bills at one figure while we record another.
      'PLN_9at9kn2ra8jtae0': { name: 'enterprise', amountZar: 250000 },
    };
    const planInfo = planMap[params.planCode];
    if (!planInfo) throw new BadRequestException(`Invalid plan code: ${params.planCode}`);

    const payload: any = {
      email: params.email,
      amount: planInfo.amountZar * 100, // Paystack expects kobo (cents)
      reference,
      plan: params.planCode, // ← THIS makes Paystack auto-create a subscription on success
      callback_url: params.callbackUrl,
      metadata: {
        companyId: params.companyId,
        planCode: params.planCode,
        planName: planInfo.name,
        custom_fields: [
          { display_name: 'Company', variable_name: 'companyId', value: params.companyId },
          { display_name: 'Plan', variable_name: 'planName', value: planInfo.name },
        ],
      },
    };

    const { data } = await axios.post(`${PAYSTACK_BASE}/transaction/initialize`, payload, {
      headers: this.headers,
    });

    if (!data.status) throw new BadRequestException(data.message);

    // Record the pending payment
    await this.prisma.withTenant(params.companyId, (tx) =>
      tx.payment.create({
        data: {
          reference,
          amount: planInfo.amountZar,
          currency: 'ZAR',
          description: `FlowOps ${planInfo.name.charAt(0).toUpperCase() + planInfo.name.slice(1)} subscription`,
          customerEmail: params.email,
          companyId: params.companyId,
          status: 'PENDING',
        },
      }),
    );

    this.logger.log(
      `Subscription checkout initialized: ${params.email} → ${planInfo.name} (ref: ${reference})`,
    );

    return {
      reference,
      authorizationUrl: data.data.authorization_url,
      accessCode: data.data.access_code,
      planName: planInfo.name,
    };
  }

  // ── Verify & activate subscription after callback ────────────────────

  /**
   * Called when Paystack redirects back to the callback URL with ?reference=xxx.
   * Verifies the transaction AND activates the subscription (plan promotion).
   *
   * Returns a rich result object suitable for the frontend callback page.
   */
  async verifyAndActivateSubscription(reference: string, companyId: string) {
    if (!this.secretKey) {
      throw new BadRequestException('Paystack is not configured');
    }
    // Fail closed without a company. An undefined companyId would drop the filter below and match
    // any tenant's payment, which is the cross-tenant write this method must not allow.
    if (!companyId) throw new ForbiddenException('No company context for this payment.');

    const { data } = await axios.get(
      `${PAYSTACK_BASE}/transaction/verify/${reference}`,
      { headers: this.headers },
    );

    if (!data.status) throw new BadRequestException(data.message);
    return this.settleSubscriptionCharge(reference, companyId, data.data);
  }

  /**
   * Settles a verified plan charge. This is the ONLY place a plan charge becomes SUCCESS and the
   * company is activated, so the two happen together or not at all. verifyPayment (the invoice route)
   * hands plan charges here too. Before that, it marked them SUCCESS without activation, and the
   * later callbacks saw SUCCESS and skipped activation: the plan was never applied.
   *
   * Idempotent: the claim is conditional, so a repeat call moves no row and activates nothing.
   */
  private async settleSubscriptionCharge(reference: string, companyId: string, tx: any) {
    const success = tx.status === 'success';

    // The payment must belong to the caller's company. The reference is globally unique, so
    // without this a company admin could verify, and activate, another company's payment.
    // A payment that is not theirs is answered as not found, the same as one that does not exist.
    const payment = await this.platform.payment.findFirst({
      where: { reference, companyId },
      select: { id: true, companyId: true, status: true, amount: true, currency: true },
    });
    if (!payment) {
      throw new NotFoundException(`No payment with reference ${reference} for this company.`);
    }

    if (!success) {
      // Never downgrade a payment that already succeeded. A failed read only records the outcome
      // of a payment that has not succeeded.
      await this.platform.payment.updateMany({
        where: { id: payment.id, companyId, status: { not: 'SUCCESS' } },
        data: {
          status: 'FAILED',
          paystackReference: tx.reference,
          paystackChannel: tx.channel,
          webhookPayload: tx,
        },
      });
      return {
        success: false,
        reference,
        message: tx.gateway_response || 'Payment was not successful. Please try again.',
        status: tx.status,
      };
    }

    // Check the amount and currency Paystack charged BEFORE any write, as the webhook and
    // verifyPayment do. Paystack's status says the charge succeeded, not that it was this payment.
    // A mismatch changes nothing: no status, no plan, no reactivation.
    if (!this.chargeMatchesPayment(tx, payment)) {
      this.logger.error(
        `verify-subscription for ${reference} returned ${tx.amount} ${tx.currency ?? '?'} against ` +
          `${payment.amount} ${payment.currency}. Not marked paid; needs review.`,
      );
      throw new ConflictException('The amount paid does not match this payment. Its status has not been changed.');
    }

    // The plan comes from the plan record only, and must match the price this payment was recorded at.
    // Checked before any write, so a mismatch changes no status and no plan.
    const planCode = this.subscriptionPlanOf(tx);
    if (planCode && this.planFieldsFor(planCode) && !this.planPriceMatches(planCode, payment)) {
      this.logger.error(`verify-subscription for ${reference}: plan ${planCode} does not match the recorded price. Not marked paid.`);
      throw new ConflictException('This payment is not for the plan Paystack recorded. Its status has not been changed.');
    }

    // Claim the transition. Only the claim that moves the row promotes and reactivates, so a repeated
    // callback does not run activation again. Same rule as the webhook.
    // The claim and the activation commit together (see handleChargeSuccess). Only the claim
    // that moves the row activates, so a repeated callback does not run activation again.
    const plan = this.planFieldsFor(planCode);
    let activatedNow = false;
    await this.platform.$transaction(async (db) => {
      const claim = await db.payment.updateMany({
        where: { id: payment.id, companyId, status: { not: 'SUCCESS' } },
        data: {
          status: 'SUCCESS',
          paystackReference: tx.reference,
          paystackChannel: tx.channel,
          customerEmail: tx.customer?.email,
          customerName: tx.customer?.first_name
            ? `${tx.customer.first_name} ${tx.customer.last_name || ''}`.trim()
            : undefined,
          paidAt: new Date(),
          // Recorded with the claim: a plan charge is marked applied only in the transaction that applies it.
          ...(plan ? { activatedAt: new Date() } : {}),
          webhookPayload: tx,
        },
      });
      if (claim.count === 1) {
        // Re-activates the company too, in case a trial lapse suspended it.
        await this.activateCompany(db, companyId, planCode, true);
        // Only a mapped plan is an activation. A charge with no plan re-activates the company but
        // changes no plan, so it must not be reported as an upgrade.
        activatedNow = plan !== undefined;
      }
    });

    // A payment can already be SUCCESS without its plan being applied: the general verify route
    // marks a row SUCCESS and does not activate. So the reply says "upgraded" only when the company
    // is on that plan. Otherwise it says the payment was received and the change is still pending.
    // It does not claim an upgrade that has not happened.
    let upgraded = activatedNow;
    if (!upgraded) {
      const wanted = this.planFieldsFor(planCode)?.plan;
      if (wanted) {
        const company = await this.platform.company.findUnique({
          where: { id: companyId },
          select: { plan: true },
        });
        upgraded = company?.plan === wanted;
      }
    }

    return {
      success: true,
      reference,
      amount: tx.amount / 100,
      currency: tx.currency || 'ZAR',
      planName: tx.plan?.name || tx.metadata?.planName || 'Professional',
      customerEmail: tx.customer?.email,
      paidAt: new Date().toISOString(),
      upgraded,
      message: upgraded
        ? 'Payment successful! Your plan has been upgraded.'
        : 'Payment received. Your plan change is still being applied. It can take a few minutes; contact support if it does not appear.',
    };
  }

  // ── Subscriptions ─────────────────────────────────────────────────────

  /**
   * Subscribe a customer to a recurring Paystack plan.
   *
   * Active plans (Flowops Holdings, Test Mode):
   *   professional → PLN_l3kobthzahnkpf3 (ZAR 19,999 / month)
   *   enterprise   → PLN_9at9kn2ra8jtae0 (ZAR 250,000 / month — custom/contact sales)
   *
   * For the free Starter plan use activateStarterPlan() instead.
   *
   * Paystack docs: POST /subscription
   */
  async createSubscription(params: {
    email: string;
    planCode: string;           // e.g. 'PLN_l3kobthzahnkpf3'
    companyId: string;
    authorization?: string;     // Paystack authorization code (reuse card)
    startDate?: string;         // ISO-8601; defaults to now
  }) {
    if (!this.secretKey) {
      this.logger.warn('Paystack not configured — subscription not created');
      return {
        configured: false,
        message:
          'Paystack is not configured. ' +
          'Add PAYSTACK_SECRET_KEY to your .env to enable subscriptions.',
      };
    }

    const payload: any = {
      customer: params.email,
      plan: params.planCode,
    };
    if (params.authorization) payload.authorization = params.authorization;
    if (params.startDate) payload.start_date = params.startDate;

    const { data } = await axios.post(`${PAYSTACK_BASE}/subscription`, payload, {
      headers: this.headers,
    });

    if (!data.status) throw new BadRequestException(data.message);

    this.logger.log(
      `Subscription created for ${params.email}: code=${data.data.subscription_code} plan=${params.planCode}`,
    );

    // Map Paystack plan codes → internal plan tier names.
    // NOTE: 'starter' is intentionally absent — it is a free tier and
    // never goes through Paystack (see activateStarterPlan()).
    const planMap: Record<string, string> = {
      'PLN_l3kobthzahnkpf3': 'professional',
      'PLN_9at9kn2ra8jtae0': 'enterprise',
    };
    await this.platform.company.update({
      where: { id: params.companyId },
      data: { plan: planMap[params.planCode] ?? params.planCode },
    });

    return data.data;
  }

  // ── Starter (free, no Paystack) ──────────────────────────────────────

  /**
   * Activate the free Starter plan for a company.
   *
   * - Sets Company.plan = 'starter' immediately.
   * - If the company holds an active paid Paystack subscription, it is
   *   cancelled before switching so they aren't double-billed.
   *
   * No Paystack transaction is created — this is purely a DB update.
   */
  async activateStarterPlan(companyId: string, activeSubscriptionCode?: string) {
    // Cancel any existing paid subscription before downgrading
    if (activeSubscriptionCode) {
      try {
        // Paystack requires an emailToken to cancel a subscription.
        // That token is sent to the customer's email by Paystack automatically
        // when they click "Manage subscription". For a server-side downgrade
        // we call the admin disable endpoint instead.
        await axios.post(
          `${PAYSTACK_BASE}/subscription/disable`,
          { code: activeSubscriptionCode, token: '' },
          { headers: this.headers },
        );
        this.logger.log(`Cancelled Paystack subscription ${activeSubscriptionCode} before Starter downgrade`);
      } catch (err: any) {
        // Log but don't block the downgrade — the subscription will expire naturally
        this.logger.warn(`Could not cancel subscription ${activeSubscriptionCode}: ${err?.message}`);
      }
    }

    await this.platform.company.update({
      where: { id: companyId },
      data: { plan: 'starter' },
    });

    this.logger.log(`Company ${companyId} downgraded to Starter (free, no billing)`);
    return { plan: 'starter', message: 'Switched to Starter plan (free). No charges will apply.' };
  }

  async getSubscription(subscriptionCode: string) {
    const { data } = await axios.get(
      `${PAYSTACK_BASE}/subscription/${subscriptionCode}`,
      { headers: this.headers },
    );
    return data.data;
  }

  async cancelSubscription(subscriptionCode: string, emailToken: string) {
    const { data } = await axios.post(
      `${PAYSTACK_BASE}/subscription/disable`,
      { code: subscriptionCode, token: emailToken },
      { headers: this.headers },
    );
    return data;
  }

  // ── Plans ─────────────────────────────────────────────────────────────

  async listPlans() {
    const { data } = await axios.get(`${PAYSTACK_BASE}/plan`, { headers: this.headers });
    return data.data;
  }

  async createPlan(dto: { name: string; amount: number; interval: string; description?: string }) {
    const { data } = await axios.post(`${PAYSTACK_BASE}/plan`, dto, { headers: this.headers });
    return data.data;
  }

  // ── Customers ─────────────────────────────────────────────────────────

  async createCustomer(email: string, name?: string) {
    const { data } = await axios.post(
      `${PAYSTACK_BASE}/customer`,
      { email, first_name: name?.split(' ')[0], last_name: name?.split(' ')[1] },
      { headers: this.headers },
    );
    return data.data;
  }

  // ── Company billing balance ────────────────────────────────────────────

  async getCompanyPayments(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.payment.findMany({
        where: { companyId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    );
  }
}
