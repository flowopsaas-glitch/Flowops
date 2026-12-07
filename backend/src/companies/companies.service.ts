import {
  Injectable, BadRequestException, ForbiddenException, ConflictException, ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { FileUploadValidator } from '../common/guards/file-upload.guard';
import { BillingService } from '../billing/billing.service';
import { pickAllowed } from '../common/pick-allowed.util';
import { extname } from 'path';
import { v4 as uuid } from 'uuid';

/**
 * Fields a tenant may edit on their OWN company via self-service update.
 * Profile + banking + branding + SLA only. Billing/platform-controlled fields
 * (plan, trialStartedAt, trialEndsAt, isActive, featureOverrides,
 * priceOverrideZar, autopilotEnabled, autopilotAggression) are intentionally
 * excluded — those are set by the owner console / billing, never self-service.
 */
const COMPANY_SELF_EDITABLE_FIELDS = [
  'name', 'tradingName', 'email', 'phone', 'address', 'city', 'country',
  'currency', 'vatNumber', 'whatsappNumber',
  'bankName', 'bankAccountHolder', 'bankAccountNumber', 'bankBranchCode', 'bankAccountType',
  'logoUrl', 'brandName', 'primaryColor', 'secondaryColor', 'invoiceHeaderColor',
  'portalBrandName', 'portalSubdomain', 'portalPrimaryColor', 'portalLogoUrl',
  'slaWarningMinutes', 'slaBreachMinutes', 'slaEscalateMinutes',
] as const;

/**
 * Customer-facing white-label fields. Re-branding the public booking/tracking
 * portal (custom subdomain, brand name, logo, colours — i.e. removing FlowOps
 * identity from customer touchpoints) is an Enterprise capability. Basic in-app
 * branding (logoUrl, primaryColor, brandName) stays available to every tier.
 */
const WHITE_LABEL_FIELDS = [
  'portalSubdomain',
  'portalBrandName',
  'portalLogoUrl',
  'portalPrimaryColor',
] as const;

@Injectable()
export class CompaniesService {
  constructor(
    private prisma: PrismaService,
    private storage: StorageService,
    private billing: BillingService,
  ) {}

  // ── Current tenant company ──────────────────────────────────────────

  async getMyCompany(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) => tx.company.findUniqueOrThrow({ where: { id: companyId } }));
  }

  /**
   * White-label re-branding (custom portal domain, brand name, logo and
   * colours — i.e. removing FlowOps identity from customer touchpoints) is an
   * Enterprise capability. The frontend hides it on lower tiers, but hiding is
   * not enforcement, so it is checked here too.
   */
  private async assertWhiteLabelAllowed(companyId: string, safe: unknown) {
    const touchesWhiteLabel = WHITE_LABEL_FIELDS.some((f) => {
      const v = (safe as any)[f];
      return v !== undefined && v !== null && v !== '';
    });
    if (touchesWhiteLabel && !(await this.billing.hasFeature(companyId, 'whiteLabel'))) {
      throw new ForbiddenException(
        'White-label branding (custom portal domain & branding) is available on the Enterprise plan. Upgrade to unlock it.',
      );
    }
  }

  async updateMyCompany(companyId: string, data: any) {
    // Allowlist tenant-editable profile/branding/banking/SLA fields ONLY.
    // Billing/platform-controlled fields (plan, trialEndsAt, trialStartedAt,
    // isActive, featureOverrides, priceOverrideZar, autopilot*) are DELIBERATELY
    // excluded — a tenant must never self-upgrade their plan or flip
    // entitlements via this self-service endpoint. (Previously it spread the
    // whole body after only stripping id/createdAt/updatedAt.)
    const safe = pickAllowed(data, COMPANY_SELF_EDITABLE_FIELDS);

    await this.assertWhiteLabelAllowed(companyId, safe);

    return this.prisma.withTenant(companyId, (tx) => tx.company.update({ where: { id: companyId }, data: safe }));
  }

  async uploadLogo(companyId: string, file: Express.Multer.File) {
    FileUploadValidator.validate(file, { category: 'image', maxSize: 2 * 1024 * 1024 });
    const safeMime = file.mimetype.toLowerCase().split(';', 1)[0].trim();
    const extensionByMime: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
    };
    const allowedExtensions: Record<string, string[]> = {
      'image/jpeg': ['.jpg', '.jpeg'],
      'image/png': ['.png'],
      'image/gif': ['.gif'],
      'image/webp': ['.webp'],
    };
    if (!allowedExtensions[safeMime]?.includes(extname(file.originalname).toLowerCase())) {
      throw new BadRequestException('Logo extension must match its declared image type');
    }
    // The logo is rendered on every branded customer-facing email and tracking
    // page, so a `Company.logoUrl` that is actually a bare object key is a
    // broken brand mark everywhere at once — and the upload has already
    // succeeded by the time anyone notices. Refuse before writing anything.
    if (!this.storage.hasPublicBase()) {
      throw new ServiceUnavailableException(
        'Logo upload is unavailable on this deployment: CLOUDFLARE_R2_PUBLIC_URL ' +
          'is not configured, so the image could not be served. No logo was changed.',
      );
    }
    const key = `logos/${companyId}/${uuid()}.${extensionByMime[safeMime]}`;
    await this.storage.upload(key, file.buffer, safeMime);
    const logoUrl = this.storage.publicFileUrl(key);
    await this.prisma.withTenant(companyId, (tx) => tx.company.update({ where: { id: companyId }, data: { logoUrl } }));
    return { logoUrl };
  }

  async updateSla(
    companyId: string,
    dto: { slaWarningMinutes?: number; slaBreachMinutes?: number; slaEscalateMinutes?: number },
  ) {
    return this.prisma.withTenant(companyId, (tx) => tx.company.update({ where: { id: companyId }, data: dto }));
  }

  async addAdmin(companyId: string, dto: any) {
    // Create user with ADMIN role in this company
    const bcrypt = await import('bcrypt');
    const passwordHash = await bcrypt.hash(dto.password || uuid(), 12);
    try {
      return await this.prisma.withTenant(companyId, (tx) =>
        tx.user.create({
          data: {
            email: dto.email.toLowerCase(),
            passwordHash,
            name: dto.name,
            phone: dto.phone,
            role: 'ADMIN',
            companyId,
          },
        }),
      );
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new ConflictException('A user with this email already exists in this company.');
      }
      throw e;
    }
  }

  // Platform-wide company listing/creation/overview used to live here behind
  // plain tenant auth (any authenticated user could list, create, or edit
  // other tenants). That surface now belongs exclusively to the owner
  // console (owner/tenants, @OwnerOnly + OwnerAuthGuard); only own-company
  // reads/updates remain, with ownership enforced in the controller.

  async findOne(id: string) {
    return this.prisma.withTenant(id, (tx) => tx.company.findUniqueOrThrow({ where: { id } }));
  }

  async update(id: string, data: any) {
    // Same allowlist and same entitlement gate as updateMyCompany.
    //
    // These two endpoints are the same operation reached by two routes, and
    // they were hardened at different times: updateMyCompany got the
    // allowlist, this one still only stripped `id` and spread the rest.
    // PATCH /companies/:id is reachable by MANAGER as well as ADMIN, so a
    // manager could have set plan: 'enterprise', trialEndsAt: null,
    // isActive: true, priceOverrideZar: 0 or featureOverrides — self-serving
    // a plan upgrade, an entitlement, or a zeroed bill, with no platform
    // involvement. It also skipped the white-label check, so the portal
    // re-branding that updateMyCompany charges for was free via this route.
    const safe = pickAllowed(data, COMPANY_SELF_EDITABLE_FIELDS);
    await this.assertWhiteLabelAllowed(id, safe);
    return this.prisma.withTenant(id, (tx) => tx.company.update({ where: { id }, data: safe }));
  }


  // ── Collections-state-sync (used by frontend collections panel) ───

  async getCollectionsSync(companyId: string) {
    // ONE context, and here the arithmetic really does depend on it: `total`
    // is the unfiltered count while the other three are filtered subsets of
    // the same table. Read across four connections a collection advancing
    // between the first and the third is counted in `total` and in none of the
    // states, so the four numbers stop summing — and a sync endpoint whose
    // numbers do not add up is worse than one that is a second stale.
    const [total, pending, inProgress, collected] = await this.prisma.withTenant(
      companyId,
      (tx) =>
        Promise.all([
          tx.collection.count({ where: { companyId } }),
          tx.collection.count({ where: { companyId, status: 'PENDING' } }),
          tx.collection.count({ where: { companyId, status: 'IN_PROGRESS' } }),
          tx.collection.count({ where: { companyId, status: 'COLLECTED' } }),
        ]),
    );
    return { total, pending, inProgress, collected, syncedAt: new Date() };
  }

  // ── Onboarding ──────────────────────────────────────────────────────

  /**
   * Returns the onboarding checklist status for a company.
   * The frontend uses this to decide whether to redirect to the wizard.
   *
   * Proper logistics onboarding follows these steps:
   *   1. Company profile (name, address, contact — already filled at signup)
   *   2. Add first driver (the field operation backbone)
   *   3. Create first waybill (proves the system works end-to-end)
   *   4. Set up branding (customer-facing identity)
   *   5. Configure notifications (WhatsApp/email templates)
   *
   * The checklist is DYNAMIC — computed from live data, not a stored flag.
   * This means even if a tenant skips onboarding, the checklist updates
   * as they naturally use the platform.
   */
  async getOnboardingStatus(companyId: string) {
    // ONE context for the three reads, but the reason is weaker than it is for
    // `getCollectionsSync` and worth saying plainly: these are independent
    // yes/no flags, not figures derived from each other, so splitting them
    // would not produce arithmetic that fails to add up. What one context buys
    // is a checklist that describes a single moment — without it a tenant who
    // has just created their first waybill can be shown "first waybill: done"
    // and "first driver: pending" from two different instants, and the
    // wizard's ordering stops meaning anything.
    //
    // A fourth read used to sit here: `collection.count`. It was never
    // destructured and no step or field below consumed it, so it was a
    // COUNT(*) paid on every onboarding poll for a number thrown away. Dropped
    // rather than carried into the new context.
    const [company, driversCount, waybillsCount] = await this.prisma.withTenant(
      companyId,
      (tx) =>
        Promise.all([
          // `company` is the tenant itself, not a row inside one — RLS does
          // not apply to it. It is in the context for the snapshot.
          tx.company.findUnique({
            where: { id: companyId },
            select: {
              name: true, email: true, phone: true, address: true,
              logoUrl: true, brandName: true, primaryColor: true,
              whatsappNumber: true, trialEndsAt: true, plan: true,
            },
          }),
          tx.driver.count({ where: { companyId, isActive: true } }),
          tx.waybill.count({ where: { companyId } }),
        ]),
    );

    // Compute each step's completion status
    const steps = {
      companyProfile: Boolean(company?.name && company?.email && company?.phone),
      firstDriver: driversCount > 0,
      firstWaybill: waybillsCount > 0,
      branding: Boolean(company?.logoUrl || company?.brandName || company?.primaryColor),
      communications: Boolean(company?.whatsappNumber),
    };

    const completedCount = Object.values(steps).filter(Boolean).length;
    const totalSteps = Object.keys(steps).length;
    const allComplete = completedCount === totalSteps;

    // A company is "onboarded" if they've completed at least 3/5 core steps
    // OR if they've explicitly marked onboarding as complete
    const effectivelyOnboarded = completedCount >= 3 || allComplete;

    return {
      steps,
      completedCount,
      totalSteps,
      progressPercent: Math.round((completedCount / totalSteps) * 100),
      allComplete,
      effectivelyOnboarded,
      shouldShowOnboarding: !effectivelyOnboarded && waybillsCount === 0 && driversCount === 0,
      companyName: company?.name ?? null,
      plan: company?.plan ?? 'starter',
      trialEndsAt: company?.trialEndsAt ?? null,
    };
  }

  /**
   * Marks onboarding as complete. The frontend wizard calls this on the
   * final "Go Live" step. This is a soft flag — the dynamic checklist
   * will still show incomplete items, but the redirect is suppressed.
   */
  async markOnboardingComplete(companyId: string) {
    // We use a simple update since the Company model doesn't have a dedicated
    // onboardingComplete column yet — we'll store it in the JSON featureOverrides
    // field as a non-feature flag. This avoids a schema migration.
    const company = await this.prisma.withTenant(companyId, (tx) => tx.company.findUnique({
      where: { id: companyId },
      select: { featureOverrides: true },
    }));
    const overrides = (company?.featureOverrides as Record<string, any>) ?? {};
    overrides._onboardingComplete = true;
    overrides._onboardingCompletedAt = new Date().toISOString();

    await this.prisma.withTenant(companyId, (tx) => tx.company.update({
      where: { id: companyId },
      data: { featureOverrides: overrides },
    }));

    return { success: true, message: 'Onboarding marked as complete. Welcome to FlowOps!' };
  }
}
