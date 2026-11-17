import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DisbursementStatus, Prisma } from '@prisma/client';
import { DISBURSEMENT_STATUSES } from './dto/disbursement.dto';

/**
 * Disbursement status graph.
 *
 * Deliberately permissive: every move the ledger allowed before is still
 * allowed, including re-opening a recovered or written-off row (a recovery can
 * bounce, and a bad debt can be collected later). What this table buys is a
 * single place where the legal predecessors of a status are DEFINED rather
 * than assumed - the write below derives its guard from it, so tightening
 * terminality later is a one-line change here, not a hunt through the service.
 */
const DISBURSEMENT_TRANSITIONS: Record<DisbursementStatus, readonly DisbursementStatus[]> = {
  OUTSTANDING: ['INVOICED', 'RECOVERED', 'WRITTEN_OFF'],
  INVOICED: ['OUTSTANDING', 'RECOVERED', 'WRITTEN_OFF'],
  RECOVERED: ['OUTSTANDING'],
  WRITTEN_OFF: ['OUTSTANDING'],
};

/**
 * Every status a row may be in and still move to `to` - derived from the graph
 * above, never hand-listed at the call site, so the guard cannot drift from the
 * rule. Re-asserting the status a row already holds is included: that is a
 * no-op, not a conflict.
 */
function legalPredecessors(to: DisbursementStatus): DisbursementStatus[] {
  const from = new Set<DisbursementStatus>([to]);
  // Object.entries widens the key to string; the cast keeps the union intact so
  // the returned array is the same type Prisma's `in` filter expects.
  const graph = Object.entries(DISBURSEMENT_TRANSITIONS) as [
    DisbursementStatus,
    readonly DisbursementStatus[],
  ][];
  for (const [candidate, targets] of graph) {
    if (targets.includes(to)) from.add(candidate);
  }
  return [...from];
}

/**
 * `recoveredAt` must agree with the status: set when a disbursement becomes
 * RECOVERED, cleared when it stops being RECOVERED, left alone otherwise. A
 * recovery date surviving on a row that has been moved back to OUTSTANDING
 * makes the ledger claim the money came back when the row itself says it did
 * not.
 */
function recoveryStamp(to: DisbursementStatus, from: DisbursementStatus): Date | null | undefined {
  if (to === 'RECOVERED') return from === 'RECOVERED' ? undefined : new Date();
  return from === 'RECOVERED' ? null : undefined;
}

/**
 * Disbursements ledger — money a forwarder pays to an authority (SARS, ports,
 * lines) ON BEHALF of a client and later recovers. Tracks paid-out vs recovered
 * with an aging view. Strictly tenant-scoped.
 */
@Injectable()
export class DisbursementsService {
  constructor(private readonly prisma: PrismaService) {}

  private async validateInvoice(companyId: string, invoiceId: unknown): Promise<string | null> {
    if (invoiceId == null || invoiceId === '') return null;
    if (typeof invoiceId !== 'string' || invoiceId.length > 128) {
      throw new BadRequestException('invoiceId must identify an invoice in this company');
    }
    const invoice = await this.prisma.withTenant(companyId, (tx) =>
      tx.invoice.findFirst({
        where: { id: invoiceId, companyId },
        select: { id: true },
      }));
    if (!invoice) throw new BadRequestException('Invoice does not exist for this company');
    return invoice.id;
  }

  list(companyId: string, query?: { status?: string; q?: string }) {
    const where: any = { companyId };
    if (query?.status) where.status = query.status;
    if (query?.q) {
      where.OR = [
        { clientName: { contains: query.q, mode: 'insensitive' } },
        { authority: { contains: query.q, mode: 'insensitive' } },
        { reference: { contains: query.q, mode: 'insensitive' } },
      ];
    }
    return this.prisma.withTenant(companyId, (tx) =>
      tx.disbursement.findMany({
        where,
        orderBy: [{ status: 'asc' }, { paidAt: 'desc' }],
        take: 500,
      }));
  }

  async get(companyId: string, id: string) {
    const d = await this.prisma.withTenant(companyId, (tx) =>
      tx.disbursement.findFirst({ where: { id, companyId } }));
    if (!d) throw new NotFoundException('Disbursement not found');
    return d;
  }

  create(companyId: string, dto: any) {
    // This insert decides which tenant the money belongs to: companyId is a
    // value this call was handed, not one it verified, and nothing downstream
    // re-checks it. Scoped, RLS's WITH CHECK rejects a create whose companyId
    // disagrees with the session — the one thing a WHERE clause cannot do here,
    // because the clause is the value under test.
    return this.prisma.withTenant(companyId, (tx) =>
      tx.disbursement.create({
      data: {
        companyId,
        fileId: dto.fileId ?? null,
        clientName: dto.clientName ?? null,
        authority: dto.authority ?? 'SARS',
        category: dto.category ?? 'DUTY',
        reference: dto.reference ?? null,
        description: dto.description ?? null,
        amount: Number(dto.amount ?? 0),
        currency: dto.currency ?? 'ZAR',
        status: dto.status ?? 'OUTSTANDING',
        paidAt: dto.paidAt ? new Date(dto.paidAt) : new Date(),
      },
    }));
  }

  /**
   * Conditional write.
   *
   * Scoped by id AND companyId AND - when `to` names a status - the set of
   * statuses the row may legally be in, so a change landing between this
   * call's read and its write matches nothing and is reported rather than
   * silently overwritten.
   *
   * That is the whole point for money. Two operators marking the SAME
   * disbursement RECOVERED and WRITTEN_OFF at once used to both get a success
   * response, and whichever wrote last decided the ledger. Now the second call
   * is told it lost, and the invoice link `markRecovered` attached can no
   * longer survive on a row a concurrent write-off turned into a written-off
   * row.
   *
   * Returns the re-read row, or null when the claim matched nothing.
   */
  private async claimStatus(
    companyId: string,
    id: string,
    to: DisbursementStatus | null,
    data: Prisma.DisbursementUpdateManyMutationInput,
  ) {
    // `companyId` is spelled out at the call site rather than buried in a
    // shared `where` variable, so the tenant-scope scanner - and anyone
    // reviewing a money write - can see the scoping without chasing a variable.
    // Typed as the Prisma inputs rather than plain objects: `legalPredecessors`
    // returns the generated status union, and widening it to string[] here
    // turns this into a write Prisma refuses to compile.
    const statusGuard: Prisma.DisbursementWhereInput =
      to === null ? {} : { status: { in: legalPredecessors(to) } };
    // The claim and the re-read share one context. They are a compare-and-set
    // pair — the row returned must be the row the CAS moved — and reading it
    // back under a second, independently established tenant is a second chance
    // to get the boundary wrong on the one query whose result the caller shows.
    return this.prisma.withTenant(companyId, async (tx) => {
      const claimed = await tx.disbursement.updateMany({
        where: { id, companyId, ...statusGuard },
        data,
      });
      if (claimed.count === 0) return null;
      return tx.disbursement.findFirst({ where: { id, companyId } });
    });
  }

  /**
   * Explain a lost claim. The row is re-read rather than guessed at, so a
   * disbursement that has vanished gets a 404 while one that merely moved gets
   * a 409 naming the status it actually holds.
   */
  private async refuseStaleTransition(
    companyId: string,
    id: string,
    to: DisbursementStatus,
    client: Prisma.TransactionClient | PrismaService,
  ): Promise<never> {
    // Reads through the same client the caller wrote with, so a refusal raised
    // inside a transaction sees that transaction's view rather than a
    // different connection's.
    //
    // The client is REQUIRED, and it used to default to `this.prisma`. Two of
    // the three callers omitted it, so this read ran on a connection with no
    // app.company_id set. Today that works: rls_strict is off and the policy
    // steps aside for a contextless connection. Under Phase 2 it matches zero
    // rows, and the method throws NotFoundException for a disbursement that
    // plainly exists — replacing the whole point of the method (a 409 naming
    // the status it actually holds) with a 404 that names nothing.
    //
    // A default like that is a silent one: every caller compiles, every test
    // passes, and the code is wrong on the day isolation is switched on.
    // Requiring the argument makes the two call sites that were skipping it
    // visible at compile time, which is where they should have been.
    const current = await client.disbursement.findFirst({
      where: { id, companyId },
      select: { id: true, status: true },
    });
    if (!current) throw new NotFoundException('Disbursement not found');
    const predecessors = legalPredecessors(to).filter((s) => s !== to);
    throw new ConflictException(
      `This disbursement is ${current.status}, which cannot move to ${to}` +
        (predecessors.length ? ` - only from ${predecessors.join(', ')}.` : '.'),
    );
  }

  async update(companyId: string, id: string, dto: any) {
    const current = await this.get(companyId, id);
    const { id: _i, companyId: _c, ...data } = dto ?? {};
    if (data.amount !== undefined) data.amount = Number(data.amount);
    if (data.paidAt) data.paidAt = new Date(data.paidAt);
    if (data.invoiceId !== undefined) {
      data.invoiceId = await this.validateInvoice(companyId, data.invoiceId);
    }

    // A status arriving on an ordinary PATCH used to be written raw: outside
    // the transition check, and with `recoveredAt` left behind when the row
    // moved back out of RECOVERED. Status moves now take the guarded path
    // whatever route they arrive by.
    const next = data.status === undefined
      ? null
      : (String(data.status) as DisbursementStatus);
    if (next !== null) {
      if (!(DISBURSEMENT_STATUSES as readonly string[]).includes(next)) {
        throw new BadRequestException(
          `Invalid status. Use: ${DISBURSEMENT_STATUSES.join(', ')}`,
        );
      }
      const stamp = recoveryStamp(next, current.status);
      if (stamp !== undefined) data.recoveredAt = stamp;
    }

    const claimed = await this.claimStatus(companyId, id, next, data);
    if (claimed) return claimed;
    if (next === null) throw new NotFoundException('Disbursement not found');
    return this.prisma.withTenant(companyId, (tx) =>
      this.refuseStaleTransition(companyId, id, next, tx),
    );
  }

  /** Mark a disbursement recovered (client reimbursed us). */
  async markRecovered(companyId: string, id: string, invoiceId?: string) {
    const current = await this.get(companyId, id);
    const validatedInvoiceId = invoiceId === undefined
      ? undefined
      : await this.validateInvoice(companyId, invoiceId);

    // The status claim and the invoice link cannot be one Prisma call.
    // `invoiceId` is a relation scalar (the Invoice relation is keyed on
    // [invoiceId, companyId]), and Prisma leaves relation scalars out of
    // UpdateManyMutationInput - so it is unreachable from a compare-and-set.
    //
    // Claim first, then link, inside one transaction: a caller that loses the
    // race never attaches an invoice to a row it did not move, and a crash
    // between the two statements cannot leave a half-applied recovery.
    //
    // withTenant IS a transaction — it opens one and sets app.company_id on it
    // — so it replaces $transaction here rather than nesting inside it. The
    // wrapped form would open two transactions to do the work of one, and the
    // outer one would be the only tenant-free thing left in the method.
    return this.prisma.withTenant(companyId, async (tx) => {
      const claimed = await tx.disbursement.updateMany({
        where: { id, companyId, status: { in: legalPredecessors('RECOVERED') } },
        data: {
          status: 'RECOVERED',
          recoveredAt: recoveryStamp('RECOVERED', current.status) ?? new Date(),
        },
      });
      if (claimed.count === 0) {
        await this.refuseStaleTransition(companyId, id, 'RECOVERED', tx);
      }
      if (validatedInvoiceId !== undefined) {
        await tx.disbursement.update({
          where: { id },
          data: { invoiceId: validatedInvoiceId },
        });
      }
      return tx.disbursement.findFirst({ where: { id, companyId } });
    });
  }

  async setStatus(companyId: string, id: string, status: string) {
    const current = await this.get(companyId, id);
    if (!(DISBURSEMENT_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(`Invalid status. Use: ${DISBURSEMENT_STATUSES.join(', ')}`);
    }
    const target = status as DisbursementStatus;
    return (
      (await this.claimStatus(companyId, id, target, {
        status: target,
        recoveredAt: recoveryStamp(target, current.status) ?? null,
      })) ??
      (await this.prisma.withTenant(companyId, (tx) =>
        this.refuseStaleTransition(companyId, id, target, tx),
      ))
    );
  }

  async remove(companyId: string, id: string) {
    await this.get(companyId, id);
    // Scoped by companyId too: the tenancy check above is a separate read, and
    // a delete that trusts only `id` is one race away from the wrong row.
    const { count } = await this.prisma.withTenant(companyId, (tx) =>
      tx.disbursement.deleteMany({ where: { id, companyId } }));
    if (count === 0) throw new NotFoundException('Disbursement not found');
    return { deleted: true };
  }

  /** Summary + aging of OUTSTANDING/INVOICED (un-recovered) disbursements. */
  async metrics(companyId: string) {
    const now = Date.now();
    const day = 86_400_000;
    // One context for the whole dashboard. These four reads are one answer,
    // and a dashboard that assembles four numbers under four independently
    // established tenants is four times as likely to get one wrong — with no
    // visible symptom, since RLS only ever subtracts rows.
    const { open, recoveredAgg, writtenAgg, totalCount } = await this.prisma.withTenant(
      companyId,
      async (tx) => {
        const open = await tx.disbursement.findMany({
          where: { companyId, status: { in: ['OUTSTANDING', 'INVOICED'] } },
          select: { amount: true, paidAt: true },
        });
        const [recoveredAgg, writtenAgg, totalCount] = await Promise.all([
          tx.disbursement.aggregate({ where: { companyId, status: 'RECOVERED' }, _sum: { amount: true } }),
          tx.disbursement.aggregate({ where: { companyId, status: 'WRITTEN_OFF' }, _sum: { amount: true } }),
          tx.disbursement.count({ where: { companyId } }),
        ]);
        return { open, recoveredAgg, writtenAgg, totalCount };
      },
    );

    const buckets = { d0_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 };
    let outstanding = 0;
    for (const d of open) {
      outstanding += d.amount || 0;
      const age = Math.floor((now - new Date(d.paidAt).getTime()) / day);
      if (age <= 30) buckets.d0_30 += d.amount || 0;
      else if (age <= 60) buckets.d31_60 += d.amount || 0;
      else if (age <= 90) buckets.d61_90 += d.amount || 0;
      else buckets.d90plus += d.amount || 0;
    }

    return {
      outstanding: Math.round(outstanding),
      outstandingCount: open.length,
      recovered: Math.round(recoveredAgg._sum.amount ?? 0),
      writtenOff: Math.round(writtenAgg._sum.amount ?? 0),
      total: totalCount,
      aging: {
        d0_30: Math.round(buckets.d0_30),
        d31_60: Math.round(buckets.d31_60),
        d61_90: Math.round(buckets.d61_90),
        d90plus: Math.round(buckets.d90plus),
      },
    };
  }

  /**
   * Recovery cockpit — the "are we getting our money back?" view.
   *
   * Rolls every disbursement up into: a recovery rate (recovered vs everything
   * paid out), client-level exposure (worst offenders, oldest age, 90d+ flag),
   * a "needs recovery invoice" prompt (paid out but not yet billed) and an
   * exposure-by-category split. All tenant-scoped, all from captured ledger data.
   */
  async recoveryCockpit(companyId: string) {
    const now = Date.now();
    const day = 86_400_000;
    const all = await this.prisma.withTenant(companyId, (tx) =>
      tx.disbursement.findMany({
        where: { companyId },
        select: { clientName: true, amount: true, status: true, paidAt: true, category: true },
      }));

    let recovered = 0, writtenOff = 0, openAmount = 0;
    let needsInvoiceAmount = 0, needsInvoiceCount = 0;
    const clientMap = new Map<string, { client: string; outstanding: number; count: number; oldestAgeDays: number; overdue90: boolean }>();
    const catMap = new Map<string, number>();

    for (const d of all) {
      const amt = d.amount || 0;
      if (d.status === 'RECOVERED') { recovered += amt; continue; }
      if (d.status === 'WRITTEN_OFF') { writtenOff += amt; continue; }

      // OUTSTANDING | INVOICED = still open (money out, not yet back).
      openAmount += amt;
      const age = Math.floor((now - new Date(d.paidAt).getTime()) / day);
      const key = d.clientName?.trim() || 'Unattributed';
      const c = clientMap.get(key) ?? { client: key, outstanding: 0, count: 0, oldestAgeDays: 0, overdue90: false };
      c.outstanding += amt;
      c.count += 1;
      c.oldestAgeDays = Math.max(c.oldestAgeDays, age);
      if (age > 90) c.overdue90 = true;
      clientMap.set(key, c);

      const cat = d.category?.toUpperCase().trim() || 'OTHER';
      catMap.set(cat, (catMap.get(cat) ?? 0) + amt);

      if (d.status === 'OUTSTANDING') { needsInvoiceAmount += amt; needsInvoiceCount += 1; }
    }

    const denom = recovered + writtenOff + openAmount;
    const recoveryRatePct = denom > 0 ? +((recovered / denom) * 100).toFixed(1) : 0;

    const clients = [...clientMap.values()]
      .map((c) => ({ ...c, outstanding: Math.round(c.outstanding) }))
      .sort((a, b) => b.outstanding - a.outstanding)
      .slice(0, 12);

    const byCategory = [...catMap.entries()]
      .map(([category, amount]) => ({ category, amount: Math.round(amount) }))
      .sort((a, b) => b.amount - a.amount);

    return {
      recoveryRatePct,
      recovered: Math.round(recovered),
      writtenOff: Math.round(writtenOff),
      openAmount: Math.round(openAmount),
      needsInvoice: { count: needsInvoiceCount, amount: Math.round(needsInvoiceAmount) },
      clients,
      byCategory,
      note:
        'Recovery rate is recovered value vs everything paid out (recovered + open + written-off). Client exposure covers un-recovered (outstanding + invoiced) disbursements. Amounts are summed in the ledger currency as captured.',
    };
  }
}
