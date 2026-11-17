import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, RailDataStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import { AuditService } from '../audit/audit.service';
import {
  RAIL_AUDIT_ACTION, RAIL_AUDIT_TARGET, RailActor, railAuditEntry, recordRailAudit,
} from './rail-audit';
import { RecordWeighbridgeReadingDto } from './dto/rail-weighbridge.dto';
import { CORRIDOR_CATALOG } from './catalog/corridors.catalog';
import { CorridorEnvelopeException, resolveCorridor } from './rail-reference';
import { axleLoadBand } from './rail-envelope';
import { deriveHold, evaluateOverload } from './rail-tariff.rules';
import { RailNetworkService } from './rail-network.service';

interface CorridorLimit {
  code: string; name: string; aliases: string[]; workbookRoutes: string[]; maxAxleLoadTonnes: number | null; dataStatus: RailDataStatus;
  /** Section-level axle-load departures, carried through so the floor can be computed. */
  envelopeExceptions?: CorridorEnvelopeException[] | null;
}

const FUTURE_SKEW_MS = 5 * 60_000;

/**
 * Namespace for the advisory lock that serialises a hold decision.
 *
 * Postgres advisory locks are one 64-bit key space shared by every user in the
 * database. Hashing a bare consignment id would put this decision in that space
 * unnamed, where a collision with another subsystem's lock is a silent
 * cross-subsystem serialisation nobody can trace. Prefixing the id with a
 * literal makes the key ours and makes the `pg_locks` row readable.
 *
 * Changing this string changes every lock key at once, i.e. during a deploy the
 * old and new code stop mutualising — two readings can interleave across that
 * boundary. It is therefore part of the contract, alongside the SQL that uses
 * it, and `scripts/advisory-lock-semantics.test.mjs` pins both.
 */
const WEIGHBRIDGE_HOLD_LOCK_NS = 'rail-weighbridge-hold-decision:';

/**
 * Weighbridge readings and the HOLD_FOR_LOAD_ADJUSTMENT hold (RAIL-014/015).
 *
 * The rule is the brief's: a wagon is overloaded when `actualTonnes > maxAxleLoadTonnes × axles`. The limit comes from the
 * consignment's corridor ONLY when that corridor's data is VERIFIED (today none is, so none is trusted), and/or from a limit the
 * caller enters with the reading (the wagon's own rating, recorded as MANUAL) — when both exist the STRICTER applies, so a
 * higher entered figure can never relax a verified limit. With neither, the reading is UNVERIFIED: it never passes and never holds.
 *
 * The same holds for the axle count: when both a registered and an entered count exist the SMALLER applies.
 *
 * Readings are append-only. The hold is derived from the most recently RECORDED reading of each wagon, so correcting an
 * overload is simply weighing the wagon again within its limit; there is no manual override of a hold.
 */
@Injectable()
export class RailWeighbridgeService {
  private readonly logger = new Logger(RailWeighbridgeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly audit: AuditService,
    private readonly networks: RailNetworkService,
  ) {}

  private async assertEntitled(companyId: string): Promise<void> {
    if (!(await this.billing.hasFeature(companyId, 'rail'))) {
      throw new ForbiddenException('Rail & Intermodal is an Enterprise feature. Upgrade your plan to record weighbridge readings.');
    }
  }

  private record(companyId: string, actor: RailActor, action: string, target: { type: string; id: string; name?: string | null }, metadata: Record<string, unknown> = {}) {
    return recordRailAudit(this.audit, this.logger, railAuditEntry(companyId, actor, action, target, metadata));
  }

  /**
   * The corridors on this tenant's network.
   *
   * The comment this replaced said the table "carries no companyId", which is
   * true and was the wrong conclusion: it carries a networkId, and networks
   * are tenant-owned. Reading it unfiltered returned every operator's
   * corridors — including the axle-load limits that decide whether a load is
   * held — to every operator.
   */
  private async corridors(companyId?: string, tx?: Prisma.TransactionClient): Promise<CorridorLimit[]> {
    const where = await this.networks.scopeFor(companyId, { isActive: true }, tx);
    const db = tx ?? this.prisma;
    const rows = await db.railCorridorNode.findMany({ where });
    // Serve the catalog ONLY when the table is unseeded. Falling back whenever
    // the scoped query came back empty would be decoration: a tenant whose
    // network has no corridors of its own would silently be weighed against
    // the catalog's published limits — and those are not their network's
    // limits. No corridor data means UNVERIFIED, which never passes and never
    // holds, rather than a confident number borrowed from somewhere else.
    if (!rows.length) {
      const seeded = await db.railCorridorNode.count({ where: { isActive: true } });
      if (seeded > 0) return [];
    }
    const source: ReadonlyArray<{ code: string; name: string; aliases?: string[] | null; workbookRoutes?: string[] | null; maxAxleLoadTonnes?: number | null; envelopeExceptions?: unknown; dataStatus: RailDataStatus }> = rows.length ? rows : CORRIDOR_CATALOG;
    return source.map((c) => ({
      code: c.code, name: c.name, aliases: [...(c.aliases ?? [])], workbookRoutes: [...(c.workbookRoutes ?? [])], maxAxleLoadTonnes: c.maxAxleLoadTonnes ?? null, dataStatus: c.dataStatus,
      envelopeExceptions: (c.envelopeExceptions ?? null) as CorridorEnvelopeException[] | null,
    }));
  }

  async list(companyId: string, filters: { consignmentId?: string } = {}) {
    await this.assertEntitled(companyId);
    const where: Prisma.RailWeighbridgeReadingWhereInput = { companyId };
    if (filters.consignmentId) where.consignmentId = filters.consignmentId;
    return this.prisma.withTenant(companyId, (tx) =>
      tx.railWeighbridgeReading.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 }),
    );
  }

  async recordReading(companyId: string, dto: RecordWeighbridgeReadingDto, actor: RailActor, now = new Date()) {
    await this.assertEntitled(companyId);

    // Rejected before a connection is opened: the timestamp is pure input
    // validation and needs nothing from the database.
    let weighedAt = now;
    if (dto.weighedAt) {
      weighedAt = new Date(dto.weighedAt);
      if (Number.isNaN(weighedAt.getTime())) throw new BadRequestException('weighedAt is not a valid date.');
      if (weighedAt.getTime() > now.getTime() + FUTURE_SKEW_MS) throw new BadRequestException('weighedAt cannot be in the future.');
    }

    // ONE context for the whole decision: read the consignment, record the
    // reading, re-derive the hold from every reading, write the hold.
    //
    // Those four steps are one decision, not four. Split across separate
    // statements the hold is computed from a set of readings that no longer
    // exists by the time it is written: this reading commits, a second operator
    // weighs another wagon, and whichever update lands last decides the hold
    // from a snapshot the other has already invalidated. The result is a
    // consignment whose hold contradicts its own readings — the one thing a
    // weighbridge must never assert, because the hold is what tells a train it
    // may depart.
    const outcome = await this.prisma.withTenant(companyId, async (tx) => {
      // ── Serialise this decision per consignment ──────────────────────────
      // One transaction is necessary but not sufficient. At READ COMMITTED two
      // operators weighing two wagons of the same consignment at the same
      // moment can each read the readings as they stand, each add one, and each
      // derive a hold from a set that excludes the other's. Both then try to
      // write the consignment: the second blocks on the first's row lock, and
      // when it is released it overwrites the hold with its own stale decision.
      // A wagon found 5 t over the limit is cleared by a clean reading of a
      // different wagon that never saw it.
      //
      // `pg_advisory_xact_lock` closes it, and it is taken BEFORE the first
      // read — a lock acquired after the readings have been read guards
      // nothing. It is released by the commit or the rollback, so there is no
      // unlock to forget and no lock survives a crash: a session-scoped
      // `pg_advisory_lock` would leak onto the pooled connection and serialise
      // unrelated requests for the life of the process.
      //
      // The key is the consignment, so two consignments never wait on each
      // other and the common case costs one round trip. The literal prefix is
      // the namespace: without it a hash of a bare id shares the lock space
      // with every other advisory-lock user in the database.
      //
      // Why a lock and not SERIALIZABLE: raising the isolation level changes
      // what every caller sees on conflict — a P2034 each one must learn to
      // retry — and it changes it for a read-modify-write that is the whole of
      // this one decision. The lock is local to the decision and invisible to
      // everyone else.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${WEIGHBRIDGE_HOLD_LOCK_NS} || ${dto.consignmentId}, 0))`;

      // 404, not 403: another tenant's consignment is invisible, as everywhere else in the rail module.
      const consignment = await tx.railConsignment.findFirst({ where: { id: dto.consignmentId, companyId }, include: { wagons: true } });
      if (!consignment) throw new NotFoundException('Rail consignment not found');
      if (consignment.status === 'CANCELLED') throw new BadRequestException('A cancelled consignment takes no new weighbridge readings.');
      const wagonNumber = dto.wagonNumber.trim();
      const wagon = consignment.wagons.find((w) => w.wagonNumber === wagonNumber);
      if (!wagon) throw new BadRequestException(`Wagon "${wagonNumber.slice(0, 40)}" is not registered on ${consignment.consignmentNumber}.`);

      // The limit. A corridor's published maximum is authoritative once it has been loaded from a
      // cited source — VERIFIED or PARTIAL. PARTIAL counts: Chapter 2 of the Network Statement
      // supplies the axle load, and what a PARTIAL corridor lacks is the vehicle profile, which
      // this check never consults. Ignoring a published axle load because of a missing profile
      // would weigh an overloaded wagon onto a 20 t line and find nothing wrong with it.
      // A limit entered with the reading (the wagon's own rating) can only make it STRICTER — a
      // higher figure must never relax a published limit, or an overload could be typed away.
      // With no published corridor limit, an entered one stands alone (MANUAL); neither, no limit.
      // The corridor limits are read here rather than before the transaction.
      //
      // They used to be fetched outside it, on the grounds that the table is
      // reference data and the transaction should be short. That reasoning
      // stopped holding when the fetch gained a network lookup: it opened a
      // second tenant context, on a second connection, before the advisory
      // lock was taken — so the limit came from one snapshot and the readings
      // from another. A hold decided from a corridor limit that no longer
      // matches the wagon it is applied to is the failure this whole method is
      // built to prevent.
      //
      // It is also cheaper now: one connection instead of two, and the
      // network lookup joins the transaction rather than opening one.
      const corridorList = await this.corridors(companyId, tx);
      const corridor = resolveCorridor(corridorList, consignment.corridor);
      const cited = corridor?.dataStatus === 'VERIFIED' || corridor?.dataStatus === 'PARTIAL';
      const envelope = cited && corridor ? axleLoadBand(corridor.maxAxleLoadTonnes, corridor.envelopeExceptions) : null;
      // Within the band the route decides, and a weighbridge does not know the route — so the
      // floor applies: the most restrictive limit the corridor publishes anywhere.
      const corridorLimit = envelope ? envelope.floorTonnes : null;
      const manualLimit = typeof dto.maxAxleLoadTonnes === 'number' ? dto.maxAxleLoadTonnes : null;
      let maxAxleLoadTonnes: number | null = null;
      let limitSource: 'CORRIDOR' | 'MANUAL' | 'NONE' = 'NONE';
      if (corridorLimit !== null && manualLimit !== null) {
        maxAxleLoadTonnes = Math.min(corridorLimit, manualLimit);
        limitSource = manualLimit < corridorLimit ? 'MANUAL' : 'CORRIDOR';
      } else if (corridorLimit !== null) {
        maxAxleLoadTonnes = corridorLimit;
        limitSource = 'CORRIDOR';
      } else if (manualLimit !== null) {
        maxAxleLoadTonnes = manualLimit;
        limitSource = 'MANUAL';
      }
      // The axle count follows the same rule as the limit: it may TIGHTEN the check, never relax it. Allowed mass is
      // limit × axles, so typing a larger count than the wagon is registered with would raise the allowance and clear a
      // genuine overload. When both are known the SMALLER applies; an entered count is only believed outright for a wagon
      // that has none registered. (A wrong register is corrected by re-registering the wagon, which is audited.)
      const registeredAxles = wagon.axles ?? null;
      const enteredAxles = dto.axles ?? null;
      const axles = registeredAxles !== null && enteredAxles !== null ? Math.min(registeredAxles, enteredAxles) : enteredAxles ?? registeredAxles;
      const axlesOverridden = registeredAxles !== null && enteredAxles !== null && enteredAxles > registeredAxles;
      const judged = evaluateOverload({ actualTonnes: dto.actualTonnes, axles, maxAxleLoadTonnes });
      const evaluation = axlesOverridden
        ? { ...judged, reason: `${judged.reason} The ${enteredAxles} axles entered exceed the ${registeredAxles} registered for ${wagonNumber}, so the registered count was used — correct the wagon register if it is wrong.` }
        : judged;

      const reading = await tx.railWeighbridgeReading.create({
        data: {
          companyId, consignmentId: consignment.id, wagonId: wagon.id, wagonNumber, weighbridge: dto.weighbridge?.trim() || null, weighedAt, actualTonnes: dto.actualTonnes,
          axles, maxAxleLoadTonnes, limitSource, corridorCode: corridor?.code ?? null, allowedTonnes: evaluation.allowedTonnes, excessTonnes: evaluation.excessTonnes,
          status: evaluation.status, note: dto.note?.trim() || null, createdById: actor.id, createdByEmail: actor.email,
        },
      });

      // The hold follows the LATEST reading of each wagon.
      const all = await tx.railWeighbridgeReading.findMany({ where: { companyId, consignmentId: consignment.id }, orderBy: { createdAt: 'asc' } });
      const decision = deriveHold(all);
      const wasHeld = consignment.holdStatus === 'HOLD_FOR_LOAD_ADJUSTMENT';
      if (decision.held) {
        await tx.railConsignment.update({
          where: { id: consignment.id, companyId },
          data: { holdStatus: 'HOLD_FOR_LOAD_ADJUSTMENT', holdReason: decision.reason, holdSetAt: wasHeld ? consignment.holdSetAt ?? now : now, holdClearedAt: null },
        });
      } else if (wasHeld) {
        await tx.railConsignment.update({ where: { id: consignment.id, companyId }, data: { holdStatus: 'NONE', holdReason: null, holdClearedAt: now } });
      }

      // Everything the audit needs, captured before the row was written: the
      // cleared-hold entry quotes the reason the consignment HAD, which the
      // update above has since nulled.
      return { reading, evaluation, decision, wasHeld, consignment, axlesEntered: enteredAxles, axlesRegistered: registeredAxles, axlesOverridden };
    });

    const { reading, evaluation, decision, wasHeld, consignment } = outcome;

    // Audited AFTER the transaction commits, and never inside it. An entry
    // written inside would be rolled back with the work it describes, leaving
    // no trace of an attempt that reached the database; worse, one written
    // between the reading and the hold update could describe a hold that was
    // never set. `recordRailAudit` swallows failures and logs them, so a failed
    // audit cannot lose the reading either way — but it should never contradict
    // what the database holds.
    await this.record(companyId, actor, RAIL_AUDIT_ACTION.WEIGHBRIDGE_READING_RECORDED, { type: RAIL_AUDIT_TARGET.WEIGHBRIDGE_READING, id: reading.id, name: `${consignment.consignmentNumber} ${outcome.reading.wagonNumber}` }, {
      consignmentId: consignment.id, consignmentNumber: consignment.consignmentNumber, wagonNumber: outcome.reading.wagonNumber, actualTonnes: dto.actualTonnes,
      axles: outcome.reading.axles, maxAxleLoadTonnes: outcome.reading.maxAxleLoadTonnes, limitSource: outcome.reading.limitSource,
      status: evaluation.status, excessTonnes: evaluation.excessTonnes, axlesEntered: outcome.axlesEntered, axlesRegistered: outcome.axlesRegistered, axlesOverridden: outcome.axlesOverridden,
    });

    const target = { type: RAIL_AUDIT_TARGET.CONSIGNMENT, id: consignment.id, name: consignment.consignmentNumber };
    if (decision.held) {
      if (!wasHeld) {
        await this.record(companyId, actor, RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_SET, target, { readingId: reading.id, wagons: decision.wagons, totalExcessTonnes: decision.totalExcessTonnes });
      }
    } else if (wasHeld) {
      await this.record(companyId, actor, RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_CLEARED, target, { readingId: reading.id, previousReason: consignment.holdReason });
    }

    return {
      reading,
      evaluation,
      hold: {
        held: decision.held,
        status: decision.held ? 'HOLD_FOR_LOAD_ADJUSTMENT' : 'NONE',
        reason: decision.reason,
        wagons: decision.wagons,
        totalExcessTonnes: decision.totalExcessTonnes,
        // §5.2.11: past 3 t over, the wagon may not proceed at all. Re-weighing does not
        // clear this — the wagon has to come off the train.
        safetyStop: decision.safetyStop,
        changed: decision.held !== wasHeld,
      },
    };

  }
}
