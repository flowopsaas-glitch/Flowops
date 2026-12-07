import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import { EmailService } from '../email/email.service';
import { ConfigService } from '@nestjs/config';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';

const escapeHtml = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * SLA Breach Alert Engine — runs every 10 minutes.
 * Checks in-transit deliveries against company SLA thresholds and fires
 * WhatsApp + email alerts when a delivery is about to breach or has breached.
 */
@Injectable()
export class SlaAlertsService {
  private readonly logger = new Logger(SlaAlertsService.name);

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private whatsapp: WhatsAppService,
    private email: EmailService,
    private config: ConfigService,
    private readonly cronLock: CronLockService,
  private readonly platform: PlatformPrismaService,
  ) {}

  @Cron('*/10 * * * *') // Every 10 minutes
  async checkSlaBreaches() {
    const __cronResult = await this.cronLock.run('sla:breaches', 600 * 1000, async () => {
      try {
        await this.evaluate();
      } catch (err) {
        this.logger.warn(`SLA breach check failed: ${err}`);
      }
    });
    return __cronResult ?? undefined;
  }

  async evaluate() {
    const companies = await this.platform.company.findMany({
      where: { isActive: true },
      select: { id: true, name: true, slaWarningMinutes: true, slaBreachMinutes: true, slaEscalateMinutes: true, whatsappNumber: true, email: true },
    });

    let totalWarnings = 0;
    let totalBreaches = 0;

    for (const company of companies) {
      const now = Date.now();
      const warningThreshold = now - (company.slaWarningMinutes * 60_000);
      const today = new Date(now).toISOString().slice(0, 10);

      // Phase 1 (scoped read): fetch the oldest stuck waybills and today's SLA
      // alerts inside the company's tenant transaction so RLS applies under Phase 2.
      const { atRiskWaybills, existingAlerts } = await this.prisma.withTenant(
        company.id,
        async (tx) => {
          const atRisk = await tx.waybill.findMany({
            where: {
              companyId: company.id,
              status: { in: ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'COLLECTED'] },
              updatedAt: { lt: new Date(warningThreshold) },
            },
            select: {
              id: true, trackingNumber: true, recipientName: true,
              recipientPhone: true, recipientEmail: true,
              status: true, updatedAt: true, riskLevel: true,
            },
            // Process the oldest stuck deliveries first so the worst breaches
            // are never starved behind newer ones when more than 100 are due.
            orderBy: { updatedAt: 'asc' },
            take: 100,
          });
          if (atRisk.length === 0) {
            return { atRiskWaybills: atRisk, existingAlerts: [] as Array<{ title: string; type: string }> };
          }
          const existing = await tx.notification.findMany({
            where: {
              companyId: company.id,
              type: { in: ['SLA_BREACH', 'SLA_WARNING'] },
              createdAt: { gte: new Date(today) },
            },
            select: { title: true, type: true },
          });
          return { atRiskWaybills: atRisk, existingAlerts: existing };
        },
      );

      if (atRiskWaybills.length === 0) continue;

      // Track warnings and breaches separately so an earlier SLA_WARNING does
      // not suppress a same-day SLA_BREACH escalation for the same parcel.
      const warnedToday = new Set<string>();
      const breachedToday = new Set<string>();
      for (const n of existingAlerts) {
        const match = n.title.match(/·\s(.+)$/);
        const tracking = match ? match[1].trim() : '';
        if (!tracking) continue;
        if (n.type === 'SLA_BREACH') breachedToday.add(tracking);
        else warnedToday.add(tracking);
      }

      for (const waybill of atRiskWaybills) {
        const ageMinutes = Math.round((now - new Date(waybill.updatedAt).getTime()) / 60_000);
        const isBreached = ageMinutes >= company.slaBreachMinutes;
        const isWarning = !isBreached && ageMinutes >= company.slaWarningMinutes;

        if (!isWarning && !isBreached) continue;
        if (isBreached && breachedToday.has(waybill.trackingNumber)) continue;
        if (isWarning && (warnedToday.has(waybill.trackingNumber) || breachedToday.has(waybill.trackingNumber))) {
          continue;
        }

        const alertType = isBreached ? 'SLA_BREACH' : 'SLA_WARNING';
        const newRiskLevel = isBreached ? 'CRITICAL' : 'HIGH';
        const title = isBreached
          ? `🚨 SLA BREACH · ${waybill.trackingNumber}`
          : `⚠️ SLA Warning · ${waybill.trackingNumber}`;
        const body = `${waybill.trackingNumber} → ${waybill.recipientName} has been in ${waybill.status} for ${ageMinutes} min (threshold: ${isBreached ? company.slaBreachMinutes : company.slaWarningMinutes} min).`;

        // Phase 2 (scoped atomic write): verify the parcel is still in the same
        // active status before escalating risk + persisting the alert. External
        // WhatsApp/SMTP dispatch stays outside withTenant so network delays never
        // hold DB connections open.
        const persisted = await this.prisma.withTenant(company.id, async (tx) => {
          const claimed = await tx.waybill.updateMany({
            where: {
              id: waybill.id,
              companyId: company.id,
              status: waybill.status,
            },
            data: {
              riskLevel: newRiskLevel,
              riskNotes: `SLA ${isBreached ? 'BREACHED' : 'WARNING'} — ${ageMinutes} min since last status update`,
            },
          });
          if (claimed.count === 0) return false;

          await tx.notification.create({
            data: { companyId: company.id, title, body, type: alertType },
          });
          return true;
        });

        if (!persisted) continue;
        if (isBreached) breachedToday.add(waybill.trackingNumber);
        else warnedToday.add(waybill.trackingNumber);

        // Send WhatsApp alert to company (strictly outside DB transaction)
        if (company.whatsappNumber && isBreached) {
          try {
            await this.whatsapp.sendMessage(
              company.id,
              company.whatsappNumber,
              `🚨 SLA BREACH: ${waybill.trackingNumber} → ${waybill.recipientName} has been in "${waybill.status}" for ${ageMinutes} min. Immediate action required.`,
            );
          } catch (e) {
            this.logger.warn(`WhatsApp SLA alert failed for ${company.name}: ${e}`);
          }
        }

        // Send email alert to company (strictly outside DB transaction)
        if (company.email) {
          const appUrl = this.config.get('APP_URL', 'http://localhost:8080');
          await this.email.send({
            to: company.email,
            subject: title,
            text: body,
            html: `
              <div style="font-family:Inter,sans-serif;max-width:500px;margin:0 auto">
                <div style="background:${isBreached ? '#ef4444' : '#f59e0b'};color:#fff;padding:16px 20px;border-radius:12px 12px 0 0">
                  <h2 style="margin:0;font-size:16px">${escapeHtml(title)}</h2>
                </div>
                <div style="border:1px solid #e5e7eb;border-top:0;padding:20px;border-radius:0 0 12px 12px">
                  <p style="margin:0 0 12px">${escapeHtml(body)}</p>
                  <p style="margin:0 0 8px"><strong>Tracking:</strong> ${escapeHtml(waybill.trackingNumber)}</p>
                  <p style="margin:0 0 8px"><strong>Recipient:</strong> ${escapeHtml(waybill.recipientName)}</p>
                  <p style="margin:0 0 16px"><strong>Age:</strong> ${ageMinutes} minutes</p>
                  <a href="${escapeHtml(appUrl)}/waybills" style="display:inline-block;padding:10px 20px;background:#3b82f6;color:#fff;border-radius:8px;text-decoration:none;font-weight:bold">View in FlowOps</a>
                </div>
              </div>
            `,
          }).catch((e) => this.logger.warn(`Email SLA alert failed: ${e}`));
        }

        if (isBreached) totalBreaches++;
        else totalWarnings++;
      }
    }

    if (totalWarnings + totalBreaches > 0) {
      this.logger.log(`SLA check: ${totalWarnings} warnings, ${totalBreaches} breaches`);
    }
    return { warnings: totalWarnings, breaches: totalBreaches };
  }
}
