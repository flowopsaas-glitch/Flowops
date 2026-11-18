import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { spawn } from 'child_process';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { AiDiscoveryService } from './ai-discovery.service';
import { AiDevOpsService } from './ai-devops.service';

@Injectable()
export class AiAutonomyService {
  private readonly logger = new Logger('CLAW_AUTONOMY_HUB');

  constructor(
    private readonly prisma: PrismaService,
    private readonly discovery: AiDiscoveryService,
    private readonly devops: AiDevOpsService,
    private readonly config: ConfigService,
    private readonly cronLock: CronLockService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  /**
   * Orchestrates the scheduled intelligence sweep for security, 
   * performance, and operational logistics.
   * Scheduled: Runs every 4 hours
   */
  @Cron('0 */4 * * *')
  async performIntelligenceSweep(): Promise<void> {
    const __cronResult = await this.cronLock.run('ai:intelligence-sweep', 3600 * 1000, async () => {
      this.logger.log('🚀 CLAW: Initiating multi-tool intelligence sweep...');

      try {
        // Run security and observability audits concurrently without unhandled exclusions
        await Promise.allSettled([
          this.runSemgrepAudit(),    // Pattern-based security analysis
          this.runTrivyAudit(),      // Native dependency supply chain security
          this.syncSigNozMetrics(),  // Performance infrastructure analysis
          this.auditEmailLogistics() // Logistics extraction pipeline execution
        ]);
      
        this.logger.log('✅ CLAW: Intelligence sweep completed successfully.');
      } catch (err: any) {
        this.logger.error(`Critical systemic structural failure in CLAW Intelligence Sweep: ${err.message}`);
      }
    });
    return __cronResult ?? undefined;
  }

  /** 
   * 🛡️ SEMGREP: Scans code for pattern-based vulnerabilities 
   * Hardened against DEP0190 command parsing exploits
   */
  private async runSemgrepAudit(): Promise<void> {
    try {
      this.logger.log('🕵️ Launching secure Semgrep static pattern scan...');
      const stdout = await this.executeSecureCommand('semgrep', ['scan', '--json', '--config', 'auto']);
      
      if (!stdout) return;
      
      const data = JSON.parse(stdout);
      if (data?.results?.length > 0) {
        this.logger.warn(`Detected ${data.results.length} code pattern discrepancies via Semgrep. Dispatched to threat analyzer...`);
        await this.discovery.analyzeSecurityThreats('SEMGREP', data.results);
      }
    } catch (e: any) {
      // semgrep is an OPTIONAL dev tool, not bundled in the production image.
      // Its absence (spawn ENOENT) is expected — log at debug, never as an error.
      this.logger.debug(`Semgrep scan skipped (tool not available): ${e.message}`);
    }
  }

  /** 
   * 🔍 TRIVY: Scans for critical dependency vulnerabilities
   * Safely bridges automation tracking components cleanly
   */
  private async runTrivyAudit(): Promise<void> {
    try {
      this.logger.log('📦 Launching secure Trivy binary file-system scan...');
      const stdout = await this.executeSecureCommand('trivy', ['fs', '--format', 'json', '.']);
      
      if (!stdout) return;

      const data = JSON.parse(stdout);
      const criticals = data.Results?.flatMap((r: any) => r.Vulnerabilities || [])
        .filter((v: any) => v.Severity === 'CRITICAL');
      
      if (criticals?.length > 0) {
        this.logger.warn(`Detected ${criticals.length} critical vulnerabilities via Trivy tracking matrix.`);
        
        // Executes verified auto-repair via proxy mapping paths inside AiDevOpsService
        await this.devops.executeAutoRepair('package.json', 'Security patch: Vulnerable dependencies detected');
      }
    } catch (e: any) {
      // trivy is an OPTIONAL dev tool, not bundled in the production image.
      this.logger.debug(`Trivy scan skipped (tool not available): ${e.message}`);
    }
  }

  /**
   * 📊 SIGNOZ: Placeholder — only runs when a SigNoz/ClickHouse tracing
   * backend is attached (OTEL_EXPORTER_OTLP_ENDPOINT is set). Without it,
   * this is a no-op rather than a guaranteed-to-fail raw query every sweep.
   */
  private async syncSigNozMetrics(): Promise<void> {
    const otelEndpoint = this.config?.get?.('OTEL_EXPORTER_OTLP_ENDPOINT') ?? '';
    if (!otelEndpoint) return; // No tracing backend — skip entirely
    // Future: query SigNoz ClickHouse for slow traces when infra is attached.
  }

  /** 📦 EMAIL HUB: Processes logistics data extraction and promotion */
  private async auditEmailLogistics(): Promise<void> {
    try {
      // Filter for unresolved items that contain body text to prevent type runtime drops.
      // `resolved` is the canonical "handled" flag (a `status` column also exists
      // since the Email Hub revamp, but `resolved` stays the source of truth here).
      const pendingItems = await (this.platform as any).emailHubItem.findMany({
        where: { 
          resolved: false,
          body: { not: null }
        } 
      });

      for (const item of pendingItems) {
        if (!item.body) continue;

        const result = await this.discovery.extractLogisticsData(item.body);

        // Guard: reject the AI fallback error-object. The extractor returns a
        // sentinel value when parsing fails — { referenceNumber: 'ERROR-PARSING', ... }.
        // We must never write that to the database as a real waybill.
        if (!result) continue;
        if (result.referenceNumber === 'ERROR-PARSING') {
          this.logger.warn(`EmailHubItem ${item.id}: extraction returned error sentinel — skipping waybill creation.`);
          continue;
        }
        // All required fields must be present and non-placeholder before promotion.
        const requiredFields: (keyof typeof result)[] = ['referenceNumber', 'pickupAddress', 'receiverCity'];
        const hasPlaceholders = requiredFields.some(
          (f) => !result[f] || result[f] === 'Unknown',
        );
        if (hasPlaceholders) {
          this.logger.warn(`EmailHubItem ${item.id}: extraction result has missing/unknown fields — skipping promotion. Fields: ${JSON.stringify(result)}`);
          continue;
        }

        await this.promoteToWaybill(item, result);
      }
    } catch (error: any) {
      this.logger.error(`Logistics extraction bridge flagged an operation fault: ${error.message}`);
    }
  }

  /**
   * Promote one extracted email into a Waybill and mark the hub item handled.
   *
   * Three things were wrong here, and together they meant this promotion had
   * never once succeeded:
   *
   * 1. THE FIELDS DID NOT EXIST. The extractor returns
   *    `{ pickupAddress, closingTime, pallets, referenceNumber, receiverCity }`.
   *    Waybill has none of those columns — it has `trackingNumber`,
   *    `senderAddress`, `recipientAddress` and `description`. The old code
   *    spread `...result` straight into `create`, so Prisma rejected it with
   *    `Unknown argument 'referenceNumber'` on every single run. `trackingNumber`
   *    is also required with no default and was never supplied.
   *
   * 2. ONE BAD ITEM ABORTED THE BATCH. The try/catch wrapped the whole loop, so
   *    the first failure skipped every remaining item.
   *
   * 3. NOTHING WAS ATOMIC. Creating the waybill and marking the item handled
   *    were separate writes, so a crash between them left a waybill whose
   *    source email still looked unresolved — and the next sweep promoted it
   *    again.
   *
   * The pair now runs in one transaction, and a duplicate tracking number is
   * treated as "already promoted" rather than an error to retry forever.
   */
  private async promoteToWaybill(item: any, result: any): Promise<void> {
    const trackingNumber = String(result.referenceNumber ?? '').trim();
    if (!trackingNumber) {
      this.logger.warn(`EmailHubItem ${item.id}: no reference number — not promoting.`);
      return;
    }

    // Everything the extraction carries that has nowhere to go on a Waybill.
    // Dropping it silently would lose the operator's detail, so it rides along
    // in `description`.
    const extras = [
      result.pallets ? `Pallets: ${result.pallets}` : null,
      result.closingTime ? `Closing time: ${result.closingTime}` : null,
      result.receiverCity ? `Receiver city: ${result.receiverCity}` : null,
    ].filter(Boolean);

    // `resolved` is the canonical handled flag; `status` keeps the Email Hub UI
    // in step with it.
    const handled = { resolved: true, needsOpsAction: false, status: 'RESOLVED' };

    try {
      // withTenant, not $transaction: the sweep has no tenant of its own, but
      // every row this writes belongs to one. Naming it here is what makes the
      // waybill create and the hub update run under RLS for that company.
      await this.prisma.withTenant(String(item.companyId), async (tx) => {
        // Every field is coerced to a concrete type on purpose. Prisma's
        // create input is a union of the checked form (relation `company`) and
        // the unchecked form (scalar `companyId`), and an `any`-typed field
        // makes TypeScript unable to pick a side - it then reports the whole
        // object as unassignable rather than naming the real problem.
        // senderName, senderPhone, recipientName and recipientPhone are all
        // required and NOT nullable on Waybill - only the email columns are.
        // The extraction carries no name or phone for either side, so those
        // arrive blank and whatever the source email does know (the sender's
        // name and the addresses on both sides) is carried across. The blank
        // fields are why the promoted waybill still needs an operator to
        // complete it rather than going straight to a driver.
        const data: Prisma.WaybillUncheckedCreateInput = {
          companyId: String(item.companyId),
          trackingNumber,
          senderName: String(item.senderName ?? ''),
          senderPhone: '',
          senderEmail: item.senderEmail ? String(item.senderEmail) : null,
          senderAddress: String(result.pickupAddress ?? ''),
          recipientName: '',
          recipientPhone: '',
          recipientEmail: item.recipientEmail ? String(item.recipientEmail) : null,
          recipientAddress: String(result.receiverCity ?? ''),
          description: extras.length ? extras.join(' | ') : null,
        };
        await tx.waybill.create({ data });
        // Scoped by companyId as well as id, so the write cannot reach past
        // the tenant that owns the item.
        await tx.emailHubItem.updateMany({
          where: { id: item.id, companyId: item.companyId },
          data: handled,
        });
      });
      this.logger.log(`Successfully promoted EmailHubItem entry ID ${item.id} to enterprise Waybill ${trackingNumber}.`);
    } catch (error: any) {
      // A waybill with this tracking number already exists for the company
      // (@@unique([trackingNumber, companyId])). The email was therefore
      // already promoted on an earlier sweep, so mark it handled instead of
      // leaving it to be re-promoted — and re-LLM'd — every four hours.
      if (error?.code === 'P2002') {
        await this.prisma.withTenant(String(item.companyId), (tx) =>
          tx.emailHubItem.updateMany({
            where: { id: item.id, companyId: item.companyId },
            data: handled,
          }),
        );
        this.logger.warn(
          `EmailHubItem ${item.id}: waybill ${trackingNumber} already exists — marked handled without promoting again.`,
        );
        return;
      }
      // One item's failure must not stop the rest of the batch.
      this.logger.error(`EmailHubItem ${item.id}: promotion failed — ${error?.message ?? error}`);
    }
  }

  /**
   * 🛡️ Isolated Subprocess Command Spawner
   * Completely bypasses system shell environments to clear DEP0190 warnings.
   */
  private executeSecureCommand(executable: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        shell: false, // Prevents terminal concatenation execution vulnerabilities
        cwd: process.cwd(),
      });

      let stdoutData = '';
      let stderrData = '';

      child.stdout.on('data', (data) => (stdoutData += data.toString()));
      child.stderr.on('data', (data) => (stderrData += data.toString()));

      child.on('close', (code) => {
        if (code !== 0) {
          return reject(new Error(`Binary execution path [${executable}] failed with code ${code}: ${stderrData}`));
        }
        resolve(stdoutData.trim());
      });

      child.on('error', (err) => {
        reject(new Error(`Failed to initialize external execution token: ${err.message}`));
      });
    });
  }
}

