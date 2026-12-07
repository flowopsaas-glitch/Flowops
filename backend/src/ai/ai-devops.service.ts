import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { spawn } from 'child_process';
import { AiService } from './ai.service';
import { CompetitiveIntelligenceService } from './competitive-intelligence.service';
import { PrismaService } from '../prisma/prisma.service';
import { isAiSelfRepairAllowed } from './ai-security.policy';
import * as fs from 'fs/promises';
import * as path from 'path';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';

/** Result of an auto-repair attempt. `blocked` is set when a safety gate refused to run. */
export interface RepairResult {
  repaired: boolean;
  file: string;
  branch: string | null;
  pushedUpstream: boolean;
  processedAt: string;
  blocked?: boolean;
  reason?: string;
}

@Injectable()
export class AiDevOpsService {
  private readonly logger = new Logger(AiDevOpsService.name);
  private readonly backupDirectory = path.join(process.cwd(), 'storage', 'snapshots', 'code-recovery');

  constructor(
    @Inject(forwardRef(() => AiService))
    private readonly aiService: AiService,
    private readonly prisma: PrismaService,
    private readonly intel: CompetitiveIntelligenceService,
  private readonly platform: PlatformPrismaService,
  ) {}

  /**
   * CLAW market-gap ideation. Asks the model what logistics capabilities the
   * SA market is missing, then queues each idea as a trackable "upgrade" action
   * item for a human to review (Done / Dismiss). It does NOT deploy anything.
   *
   * Replaces the former learnAndEvolve / injectCompetitiveFeature path, which
   * claimed to "self-deploy feature nodes" but only wrote a log row (and could
   * silently flip company.isActive). CLAW proposes; people decide and build.
   *
   * @param companyId optional — queue for one tenant; omit to queue for all active tenants.
   * @returns the list of suggested capabilities.
   */
  async suggestPlatformUpgrades(companyId?: string): Promise<string[]> {
    this.logger.log('🌐 [CLAW IDEATION] Scanning the SA logistics market for capability gaps...');
    const researchQuery = 'Identify unique logistics features missing in the South African (ZAR) gig economy.';

    let ideas: string[] = [];
    try {
      ideas = (await this.aiService.analyzeMarketGaps(researchQuery))
        .map((s) => s.trim())
        .filter(Boolean);
    } catch (error: any) {
      this.logger.error(`[CLAW IDEATION] Market-gap analysis failed: ${error?.message || error}`);
      return [];
    }
    if (ideas.length === 0) return [];

    const companies = companyId
      ? [{ id: companyId }]
      : await this.platform.company.findMany({ where: { isActive: true }, select: { id: true } });

    for (const c of companies) {
      for (const idea of ideas) {
        try {
          await this.intel.recordUpgradeSuggestion(c.id, idea);
        } catch (e: any) {
          this.logger.error(`[CLAW IDEATION] Could not queue suggestion for ${c.id}: ${e.message}`);
        }
      }
    }

    this.logger.log(`✨ [CLAW IDEATION] Queued ${ideas.length} upgrade suggestion(s) for review: ${ideas.join(', ')}`);
    return ideas;
  }
     /**
   * 🔄 Compatibility Proxy Alias
   * Routes legacy orchestrator execution triggers from AiAutonomyService cleanly to the unified self-healing engine.
   */
  async executeAutoRepair(fileName: string, context?: string): Promise<RepairResult> {
    this.logger.log(`🔄 [PROXY_REDIRECT] Forwarding legacy auto-repair invocation to verified script restoration core engine...`);
    return this.repairScript(fileName, context);
  }

  /**
   * Directly addresses script anomalies caught during runtime crashes or watchdog surveys.
   */
  async repairScript(fileName: string, context?: string): Promise<RepairResult> {
    const resolutionTimestamp = new Date().toISOString();

    // ── FAIL-CLOSED GATE ─────────────────────────────────────────────────────
    // Self-repair creates a git branch, overwrites a source file, runs the
    // build, pushes to origin and — on any failure — runs `git reset --hard`
    // against the live working tree. None of that may happen in production
    // unless an operator has explicitly opted in with ALLOW_AI_SELF_REPAIR=true.
    // Checked before ANY git, file or process operation.
    if (!isAiSelfRepairAllowed()) {
      this.logger.error(
        `🛑 [SELF_REPAIR_BLOCKED] Refusing to repair "${String(fileName).slice(0, 120)}": NODE_ENV=production and ALLOW_AI_SELF_REPAIR is not "true".`,
      );
      return {
        repaired: false,
        file: fileName,
        branch: null,
        pushedUpstream: false,
        processedAt: resolutionTimestamp,
        blocked: true,
        reason: 'SELF_REPAIR_DISABLED_IN_PRODUCTION',
      };
    }

    // The target must be a bare file name inside src/ai — never a path.
    if (!this.isSafeRepairTarget(fileName)) {
      this.logger.error(`🛑 [SELF_REPAIR_BLOCKED] Invalid repair target rejected: "${String(fileName).slice(0, 120)}"`);
      return {
        repaired: false,
        file: String(fileName),
        branch: null,
        pushedUpstream: false,
        processedAt: resolutionTimestamp,
        blocked: true,
        reason: 'INVALID_REPAIR_TARGET',
      };
    }

    this.logger.warn(`🔧 [SELF_REPAIR] Executing script recovery block sequence for target: ${fileName}`);
    
    const sourceFilePath = this.resolveWorkspaceFilePath(fileName);
    const targetBranch = `claw-fix/${path.basename(fileName, path.extname(fileName))}-${Date.now()}`;
    let initialBranchName = 'main';
    let pushedUpstream = false;

    try {
      // 1. Fetch current repository head context
      initialBranchName = await this.executeGitCommand(['rev-parse', '--abbrev-ref', 'HEAD']);
      
      // 2. Checkout clean feature branch environment
      this.logger.log(`🌿 [GIT_ISOLATION] Spawning target repair feature branch: ${targetBranch}`);
      await this.executeGitCommand(['checkout', '-b', targetBranch]);

      // 3. Rollback Backup Phase: Capture a baseline snapshot copy locally
      await this.createFileRollbackSnapshot(sourceFilePath, fileName);

      // 4. Mutation Execution Phase: Inject patch corrections
      if (context === "UI_BLANK_PAGE_DETECTED" && fileName.endsWith('.tsx')) {
        const recoveredUiBoilerplate = `import React from 'react';\n\nexport default function AiClawChat() {\n  return <div className="p-4 text-white font-mono bg-slate-950 border border-sky-500/30 rounded-2xl">System Reset Complete. Interface operational.</div>;\n}`;
        await fs.writeFile(sourceFilePath, recoveredUiBoilerplate, 'utf8');
      } else if (context) {
        await fs.writeFile(sourceFilePath, context, 'utf8');
      }

      // 5. Inject Automatic Formatting Corrections (--fix)
      this.logger.log(`🧹 [AUTO_FORMAT] Running lint optimizations to correct spacing or syntax stylings...`);
      try {
        await this.runSecureUpgrade('npm', ['run', 'lint', '--', '--fix']);
        this.logger.log('✅ [AUTO_FORMAT] Pre-emptive lint fixes applied cleanly to active buffer entries.');
      } catch (fixError: any) {
        this.logger.warn(`⚠️ [AUTO_FORMAT_WARNING] Lint fixer exited with non-zero output, processing static safety passes...`);
      }

      // 6. Pre-Commit Validation Gates (Static Analysis & System Compilation)
      this.logger.log(`🔍 [SAFETY_CHECK] Triggering validation checks for code file ${fileName}...`);
      try {
        await this.runSecureUpgrade('npm', ['run', 'lint']);
      } catch (lintError: any) {
        throw new Error(`Code validation failure: The modified code blocks violate active ESLint/TSLint security standards.`);
      }

      try {
        await this.runSecureUpgrade('npm', ['run', 'build']);
      } catch (buildError: any) {
        throw new Error(`Compilation validation failure: The generated patch breaks the system production bundle build routine.`);
      }

      // 7. Secure Version Control Commit Phase
      this.logger.log(`📦 [GIT_COMMIT] Indexing and committing modifications to local branch: ${targetBranch}`);
      await this.executeGitCommand(['add', sourceFilePath]);
      await this.executeGitCommand(['commit', '-m', `fix(claw): isolated auto-healing patch verified and applied to ${fileName}`]);

      // 8. Automate Remote Push Interactivity (git push origin <branch>)
      this.logger.log(`🚀 [GIT_PUSH] Syncing feature branch ${targetBranch} with upstream remote GitHub cluster...`);
      await this.executeGitCommand(['push', 'origin', targetBranch]);
      pushedUpstream = true;
      this.logger.log(`✅ [GIT_PUSH] Branch successfully synced online with GitHub storage vectors.`);

      // 9. Context Reset: Return cleanly to the original primary starting active branch track
      await this.executeGitCommand(['checkout', initialBranchName]);
      this.logger.log(`✅ [GIT_ISOLATION] Restored workspace HEAD path pointer node to branch: ${initialBranchName}`);

    } catch (repairError: any) {
      this.logger.error(`❌ [GIT_ISOLATION_ABORT] Code validation gate blocked operation for ${fileName}: ${repairError.message}. Initiating rollback...`);
      
      try {
        await this.executeGitCommand(['reset', '--hard']);
        await this.executeGitCommand(['checkout', initialBranchName]);
      } catch (rollbackErr: any) {
        this.logger.error(`🚨 [CRITICAL_ROLLBACK_FAILURE] Unable to restore workspace head pointer: ${rollbackErr.message}`);
      }

      await this.dispatchFailureNotification(fileName, targetBranch, repairError.message);
      return { repaired: false, file: fileName, branch: null, pushedUpstream: false, processedAt: resolutionTimestamp };
    }

    // No durable audit record is written, and that is a decision rather than
    // an oversight.
    //
    // There is no `aiWatchdogLog` model. The block that used to write one was
    // guarded by `if ((this.prisma as any).aiWatchdogLog)`, which was
    // permanently false — dead code, with an unreachable catch that made it
    // look like a failed write was being swallowed. It never ran at all.
    //
    // Deleted rather than implemented. Two reasons:
    //
    //   1. Self-repair is gated off in production (see isAiSelfRepairAllowed),
    //      so in the environment that matters there is nothing to audit.
    //
    //   2. The row it would have written carries no companyId. Adding that
    //      table now would create a cross-tenant table immediately before
    //      Phase 2 RLS, which is the wrong order to do those two things in.
    //
    // If self-repair is ever enabled for real, design the audit table properly
    // and tenant-scoped, in the same change.
    this.logger.log(
      `[SELF_REPAIR_PUSHED] ${targetBranch} for ${fileName}. ` +
        `Recorded in logs only — there is no database audit row for this.`,
    );

    return { repaired: true, file: fileName, branch: targetBranch, pushedUpstream, processedAt: resolutionTimestamp };
  }

  /**
   * 🔒 Secure Process Spawning Engine
   * Eliminates shell execution vulnerabilities to resolve the DEP0190 security warning.
   */
  private runSecureUpgrade(command: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        shell: false, // Core security constraint unblocking DEP0190 compliance
        cwd: process.cwd(),
      });

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (data) => (stdout += data.toString()));
      child.stderr.on('data', (data) => (stderr += data.toString()));

      child.on('close', (code) => {
        if (code !== 0) {
          return reject(new Error(stderr || `Process exited with error code ${code}`));
        }
        resolve(stdout.trim());
      });
    });
  }

  /**
   * Executes explicit Git version control calls securely without a subshell wrapper.
   */
  private async executeGitCommand(args: string[]): Promise<string> {
    try {
      return await this.runSecureUpgrade('git', args);
    } catch (error: any) {
      throw new Error(`Git command [git ${args.join(' ')}] failed: ${error.message}`);
    }
  }

  /**
   * Captures an immutable source backup code file snapshot prior to automated healing modifications.
   */
  private async createFileRollbackSnapshot(sourceFilePath: string, fileName: string): Promise<void> {
    try {
      await fs.mkdir(this.backupDirectory, { recursive: true });
      const destination = path.join(this.backupDirectory, `${Date.now()}_BAK_${fileName}`);
      
      const content = await fs.readFile(sourceFilePath, 'utf8').catch(() => null);
      if (content) {
        await fs.writeFile(destination, content, 'utf8');
        this.logger.log(`💾 [BACKUP] Local snapshot created securely at: ${destination}`);
      }
    } catch (err: any) {
      this.logger.error(`[BACKUP_FAILURE] Snapshot allocation aborted: ${err.message}`);
    }
  }

  /**
   * A repair target is a plain file name from a strict allow-list of characters.
   * (A deny-list such as path.basename() is not enough: on POSIX it does not
   * treat a backslash as a separator, so `..\\..\\x` would slip through.)
   */
  private isSafeRepairTarget(fileName: unknown): fileName is string {
    return typeof fileName === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(fileName);
  }

  /**
   * Resolves incoming file names safely to their absolute internal source folder maps.
   */
  private resolveWorkspaceFilePath(fileName: string): string {
    // Looks for matches in standard working directory zones (e.g. backend source root or component views)
    if (fileName.endsWith('.tsx')) {
      return path.resolve(process.cwd(), 'src', 'ai', fileName);
    }
    return path.resolve(process.cwd(), 'src', 'ai', fileName);
  }

  /**
   * Dispatches alerts outward to support staff or chat webhooks when a build patch fails static validation.
   */
  private async dispatchFailureNotification(file: string, branch: string, error: string): Promise<void> {
    this.logger.error(`🚨 [ALERT DISPATCH] Self-healing sequence rejected for ${file} on branch ${branch}. Diagnostic trace: ${error}`);
    // Future expansion: hook third-party notification clients here (e.g., this.mailService.sendSystemErrorAlert(...))
  }
}

