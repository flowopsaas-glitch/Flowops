# Shipment custody

Status: implemented on branch `arena/21ba8359-flowops` (PR #682, P0-02), not yet merged.
Code: `backend/src/shipments/shipment-custody.ts`.

## Problem

`Shipment.waybillId` is not unique. Before this change:

- the generic shipments API could attach a second live shipment to a waybill, and could move a shipment onto a waybill that already had one;
- each writer picked "the" shipment with its own bare `findFirst`, with no ordering and no shared definition of "live";
- an assignment could create a new shipment instead of reusing the live one, and could revive a delivered or failed row;
- the dispatch board, the cost ledger and the POD check could therefore name different drivers for the same parcel.

## Rules

1. **Live** shipments are `PENDING` and `IN_TRANSIT`. `DELIVERED` and `FAILED` are history.
2. **At most one live shipment per waybill.** A create or move that would leave a second live shipment is refused with 409. A status change that revives a history row to live is treated the same way.
3. **Current shipment** = the newest live shipment (ties broken by id). If none is live, it is the newest shipment overall, so a delivered parcel still names the driver who delivered it.
4. **Assignment reuses the live shipment** and never revives history. If there is no live shipment, a new one is created.
5. **Lock before decide.** A transaction that writes a waybill's shipments, or decides who holds the waybill, first takes the waybill row lock (`SELECT … FOR UPDATE`, or an `UPDATE` claim on the same row). Multiple waybills are locked in sorted id order to avoid deadlock.
6. **One transaction per decision.** The custody read, the authorisation and the write it authorises share one tenant context.
7. **Re-check after the lock.** Where a custody decision was read before the transaction (POD capture), the holder is read again under the lock. A change is refused with 409.
8. **A reattempt is a NEW shipment, linked to the one it retries.** The failed shipment is never revived or edited, so its cost, POD and the driver who failed it stay traceable. `acknowledgeException` with `REATTEMPT_CONFIRMED` requires a driver and a reason of at least 10 characters that says what changed (checked before any write). In one transaction, under the waybill lock, it checks that the driver belongs to this tenant, is fleet-dispatchable and passes the compliance gate; creates an `IN_TRANSIT` shipment with `reattemptOfId` set to the newest prior shipment and `reattemptReason` set; then moves the waybill to `OUT_FOR_DELIVERY`. A refusal at any step rolls back the shipment with it. The confirmation names the failure it is for by its attempt count (`expectedAttemptCount`, from the exception row the operator saw). Under the lock the reattempt proceeds only if the waybill is still `FAILED_DELIVERY` at that count, so a confirmation about an earlier failure cannot commission a trip for a later one (409). A confirmation without a count is refused (400). A LIVE shipment already holding the waybill refuses the reattempt (409) and is left as it is, whether ops assigned it or it is a failed attempt not yet recorded: ops reassign that one instead. Nothing in the reattempt path closes a LIVE shipment. A failed attempt closes the shipment that was out (`FAILED`) in the same transaction as the waybill's `FAILED_DELIVERY`; without that step the reattempt would always be refused.
9. **A failed parcel goes back out only with a holder.** Office PATCH and batch scan can also move `FAILED_DELIVERY` to `OUT_FOR_DELIVERY`, but neither carries a driver or a reason. They require a LIVE shipment with a driver, checked under the waybill lock (`assertReattemptCustody`). PATCH refuses with 409 and writes nothing. A batch scan reports the parcel as `refused` with its reason in `results`, writes nothing for it, and the request is still answered (HTTP 201, the POST default) with the rest of the batch. Use the reattempt action to create the new shipment. Moving a parcel to `FAILED_DELIVERY`, by PATCH or by batch scan, closes its LIVE shipment as `FAILED` in the same transaction, so the failed trip is never left holding a driver. A batch scan refusal is per parcel and is audited with the company.
    A recorded failure is an attempt on every path. PATCH and batch scan to `FAILED_DELIVERY` advance `attemptCount` in the same atomic claim as the status and the trip close, the same as a failed attempt recorded by operations. A reattempt confirmed on an earlier failure is then refused by its `expectedAttemptCount` (409). Both claims also bind the count they read, so a count that moved since the read loses the race. A batch scan also observes which trips are LIVE when it reads the parcel, and under the lock it closes only that trip. If a different trip holds the parcel now, the scan is reported `conflict` and nothing is closed. The status and count can read the same after a failure and a reattempt, so the trip identity is the check that catches it. PATCH binds the same way: the holder is read under the waybill lock and must be the trip `findOne` returned, and only that trip is closed. A batch scan reads the parcel and its trips under the waybill lock, so they are one state, and reads the trips only when a failure or a reattempt needs them. Under the lock, a parcel whose status, failure count or trip changed since the read is a `conflict`, checked before any custody refusal is given.
10. **Delivery and ePOD follow the holder NOW.** `recordDelivery` by a driver requires that driver to hold the LIVE shipment, checked under the waybill lock. A driver found only in the history (a failed attempt that was reattempted) is refused. The live shipment becomes `DELIVERED`. ePOD compares the shipment by identity, not only by driver, so a same-driver reattempt between read and write refuses the capture (409).

    The proof names the trip it was captured on (`shipmentId`). It is required for a driver, and the server refuses it (409) unless that is the LIVE shipment when the proof is written, so a proof from an earlier trip cannot mark a reattempt delivered. `EpodService.capture` also refuses (409) a parcel with two LIVE trips, under the claim lock, as `recordDelivery` does: the status write completes every LIVE trip, so the older one would stay LIVE on a delivered parcel. The proof also carries `capturedAt`, the time it was taken on the device. The time must parse as ISO 8601 and may be at most five minutes ahead of server time; it is checked for presence and that bound only. Custody is never decided by comparing it with a trip's creation time, because a device clock behind the server would refuse a correct proof for the live trip. An offline queue from an earlier attempt is refused by the identity check instead: its proof names the earlier shipment, which is not the LIVE one (409). A caller refused by the custody read before the upload uploads nothing. The custody decision is made again under the waybill lock before the write. If the holder changed in between, the capture is refused (409); when that happens after the upload, the objects it uploaded are removed. A repeat request by the same driver to the same recipient, after a committed delivery, is answered from the record: nothing is written or uploaded. **Open decision:** the replay match is driver, recipient and shipment. A stored delivery does not record which capture produced it. So a driver's queued proof, for a delivery that operations recorded to the same recipient on the same trip, is acknowledged with success and its signature is not stored. The fix is an additive column that holds a capture id with the delivery, matched on replay. It needs a schema change and an offline-queue contract change, so it waits for a decision. Each capture's objects get a key of their own. They are removed only on a definite rollback, when the write throws before it returns. If the write returned and the commit outcome is unknown, they are kept and logged for reconciliation, because the delivery may already name them. A delivered parcel's proof cannot be replaced (409). A delivery is refused (409) while the waybill has two LIVE shipments, before any upload and again under the lock: the write completes every LIVE shipment, so a legacy duplicate would complete a sibling that no proof verified. Nothing is closed. `GET /waybills/:id` returns `currentShipmentId`, the trip that holds the parcel by the same rule (the first LIVE shipment in the newest-first order). The driver app names that trip on the proof. It is offered only when exactly one trip is LIVE: with two, no trip is named, so a capture cannot be queued against a trip the write would refuse. An operations caller that names a `shipmentId` is checked the same way under the lock (409 if that trip is no longer LIVE); a caller that names none is checked against the LIVE trip, or its absence, under the lock too: a trip assigned while its proof uploaded refuses the write (409) and its uploads are removed. A delivery completes only a parcel a driver holds (`IN_TRANSIT`, `OUT_FOR_DELIVERY`, `AT_DESTINATION_HUB` or `FAILED_DELIVERY`): a parcel returned or cancelled while its proof was uploading is refused (409) under the lock and its uploads removed. Each upload key is recorded before its upload starts, so an upload that fails part-way is removed too.
11. **A reattempt chain stays on one waybill.** PATCH refuses to move a shipment that has `reattemptOfId` set, or one that a reattempt still points at. Unlinked shipments move as before. A failed trip that a newer trip on the same waybill supersedes cannot be made live again (409), whether or not the newer one is linked to it: assignment opens an unlinked trip after a failure, so the link alone does not show the chain. The newest failed trip can still be revived when no trip is newer.

## Writers and how each is guarded

| Writer | Guard |
| --- | --- |
| `ShipmentsService.create` | Waybill locked; 409 if a second live shipment would result. |
| `ShipmentsService.update`, custody fields (`waybillId`, `status`, `driverId`) | Old and new waybill locked; shipment re-read under lock; 409 on move or revive into live. GPS-only updates skip the lock. |
| `WaybillsService.assignDriver` | Waybill locked first; reuses the live shipment; never revives history. Status propagation is scoped to live statuses. Fleet gate and dispatch policy run in the same transaction. |
| `AutoDispatchService` (dispatch) | Waybill row claimed by `UPDATE`; reuses the live shipment; refuses to take a shipment that is `IN_TRANSIT` with another driver. |
| `LogisticsOpsService` (hub auto-reassign) | Waybill row claimed by `UPDATE`; only a live shipment is handed over; never overwrites `IN_TRANSIT` with another driver. |
| `DriverPortalService.confirmLinehaulDelivery` | Waybill row `UPDATE` precedes the live-shipment read. |
| `DriverPortalService.logDriverCost` | Lock, then ownership check (current shipment, or a manifest leg carrying it for this driver), then the cost insert, all in one tenant context. Refused waybills return not-found. |
| `DriverPortalService` collect and `CollectionsService` confirm | Create a shipment only on a waybill created in the same transaction, so no live shipment can exist yet. |
| Reattempt: `LogisticsOpsService.acknowledgeException` (REATTEMPT_CONFIRMED) | Waybill locked; driver checked (tenant, fleet, compliance); `createReattemptShipment` creates the linked `IN_TRANSIT` shipment (one-live rule, reason required); then the waybill claim to `OUT_FOR_DELIVERY`. One transaction. |
| Office PATCH (`WaybillsService.update`) to `OUT_FOR_DELIVERY` from `FAILED_DELIVERY` | Waybill locked; `assertReattemptCustody` requires a LIVE shipment with a driver; 409 otherwise, before any write. |
| Office PATCH to `FAILED_DELIVERY` | Waybill locked; holder must be the trip `findOne` returned (409 otherwise); that trip is closed `FAILED` with the count advanced in the same claim. |
| Batch scan (`WaybillsService.batchScan`) | Row and trips read under the waybill lock; `refused` in results for a parcel with no holder; `conflict` if the parcel changed since the read; nothing written for either. |
| `EpodService.capture` | Authorisation read, then one write transaction: waybill claim `UPDATE`, holder re-read, 409 if changed, 409 if two LIVE trips, then only the current shipment is marked `DELIVERED`. |

## Compliance gate on assignment

Every path that gives a driver a new live shipment is gated:

- `WaybillsService.assignDriver` and `ShipmentsService` (create and update with a driver change) call `assertFleetDispatchAllowed` and then `DriverComplianceService.assertDispatchable`.
- `AutoDispatchService` and the linehaul hand-over choose drivers with `DriverComplianceService.filterDispatchable`. Its vehicle-service blockers (`SERVICE_KM_EXCEEDED`, `SERVICE_OVERDUE`) are BLOCK severity, the same blockers as the fleet check. The fleet check's authorised-override path is not used by these callers.
- Collection custody (`CollectionsService`) evaluates compliance and records the custody anyway, logging a warning for a non-dispatchable driver. This is existing behaviour: the driver already holds the parcel.
- The driver-portal collect action does not evaluate compliance. The driver is recording a pickup they have already made. This is a product decision, listed as open below.

## Tests

- `backend/src/shipments/shipments-custody.spec.ts`: create and update guards, lock order, GPS path does not lock, cross-tenant waybill refused before lock.
- `backend/src/waybills/waybills-assign-driver.spec.ts`: reuses the newest live shipment; never revives delivered or failed; creates new when history only; lock before read.
- `backend/src/driver-portal/driver-waybill-ownership.spec.ts`: cost ownership in one transaction; current-shipment rule; manifest leg.
- `backend/src/shipments/shipments-custody.spec.ts` (helper): the reattempt links to the newest prior shipment chosen by the real ordering and goes out IN_TRANSIT; a waybill with no prior shipment links to nothing; a short reason and a live holder are refused with nothing created. The custody guard passes with a live holder and refuses with no shipment, history only, or a live shipment with no driver.
- `backend/src/logistics-ops/logistics-ops.service.spec.ts`: reattempt creates a new shipment linked to the failed one and reopens the waybill, and the failed shipment is not updated; refused without a driver, with a short reason, for a driver from another tenant, when the compliance gate refuses, and while a live shipment holds the waybill (each writes nothing); the race on the waybill claim is refused.
- `backend/src/waybills/waybill-patch-integrity.spec.ts`: PATCH and batch scan refused with no holder; allowed with a holder.
- `backend/src/waybills/waybill-patch-integrity.spec.ts` (round 3): PATCH to FAILED refuses when the live trip changed after the read and closes nothing; a batch scan to `OUT_FOR_DELIVERY` of a `FAILED_DELIVERY` parcel cancelled after the read is `conflict`, before the reattempt custody refusal (this test covers a scan to `OUT_FOR_DELIVERY`, not a scan to `FAILED_DELIVERY`); the scan takes the lock before the row read; a scan to a status with no trip does not read shipments; `findOne` selects only the driver view fields.
- `backend/src/epod/epod.service.spec.ts`: current shipment only is delivered; reassignment between read and write refuses the capture; two LIVE trips refuse the capture even when the proof names the holder.
- `backend/src/shipments/shipments.service.spec.ts` (round 4): a failed trip superseded by an UNLINKED newer trip cannot be revived (409); the newest failed trip still can.
- `backend/src/waybills/waybill-delivery-custody.spec.ts` (round 4): a parcel returned while its proof uploads is not completed and the upload is removed; an ops caller naming a trip that is not LIVE is refused, one naming the LIVE trip delivers; a failed proof upload is removed.
- `backend/src/waybills/waybill-patch-integrity.spec.ts` (round 4): `findOne` names the holder only when exactly one trip is LIVE.
- `frontend/src/lib/offlinePod.test.ts`: `queuePod` returns null and stores nothing when the device cannot take the proof.
- `backend/src/waybills/waybill-patch-integrity.spec.ts` (round 5): `findMyDeliveries` does not list a waybill through a failed trip; `findOne` offers a driver only the trip that driver holds; a PATCH that repeats the status does not write it; two LIVE trips refuse a reattempt with their own reason.
- `backend/src/waybills/waybill-delivery-custody.spec.ts` (round 5): an operations proof that names no trip is refused, and its upload removed, when a trip is assigned while it uploads.
- `backend/src/shipments/shipments.service.spec.ts` (round 5): a superseded failed trip cannot be moved out and back to revive it; a trip superseded through an unlinked trip and a reattempt chain is not revived.
- `frontend/src/pages/Deliveries/DeliveryAction.capturedAt.test.tsx` (round 5): a parcel not with a driver, or already delivered, offers no signature and names the transition needed.
- `frontend/src/pages/BatchScan.refused.test.tsx` (round 5): a parcel removed and scanned again while a batch is in flight stays queued when the response is for the earlier scan.
- `frontend/src/lib/offlinePod.test.ts` (round 5): a refused proof whose record cannot be stored stays once, marked, and is not sent again; it moves to the log on a later sync.
- `frontend/src/pages/driver/DriverManifest.test.tsx` (round 5): a 409 keeps the proof on the device, marked as refused, and says it was not sent.
- `backend/scripts/migrate-rehearsal-safety.test.mjs` (round 5): a repeated `ADD COLUMN IF NOT EXISTS` keeps a USING transform's provenance, so the clone is still queried.
- `frontend/src/pages/driver/DriverManifest.test.tsx`: a proof the device cannot save stays on screen (online and offline), is not reported as saved, and the retry sends the same capture.
- `frontend/src/pages/operations/OperationsDashboard.reattempt.test.tsx`: a retry clears the earlier refusal.
- Test doubles: `backend/src/testing/where-matcher.ts` evaluates `in`, `not`, `some`, `OR` and nested filters, applies `orderBy` and `select`, and answers only the waybill `FOR UPDATE` query. Any other SQL or operator throws, so a test cannot pass on a silently ignored filter.

Mutation checks (each makes a named test fail, then the file is restored):

- create guard removed: 2 fail;
- update guard removed: 2 fail;
- GPS path takes the lock: 1 fail;
- EPOD re-check removed: 1 fail.
- reattempt check removed: logistics 2 fail; PATCH 1 fail; batch scan 1 fail.
- PATCH failure count advance removed: 1 fail; PATCH claim not bound to the count: 2 fail.
- batch scan failure count advance removed: 1 fail; batch claim not bound to the count: 1 fail.
- batch scan trip check removed (FAILED_DELIVERY branch): 1 fail; (reattempt branch): 1 fail.
- driver-portal held list not scoped to the driver: 2 fail; ownerless rows listed: 1 fail.
- dashboard reattempt draft not discarded on a later failure: 1 fail; confirmation sends the live count: 2 fail.
- refusal stored without keeping the proof queued: 3 fail; refusal log capped at 20: 1 fail.
- PATCH trip binding removed: 1 fail; batch status/count re-check removed: 1 fail; batch trip re-check removed: 2 fail; trips read on every scan: 1 fail; observation not under the lock: 1 fail.
- ePOD two-LIVE refusal removed: 1 fail; `findOne` driver select reverted to the whole row: 1 fail.
- Round 4: superseded revive check removed: 1 fail; `findOne` holder with two LIVE trips not suppressed: 1 fail; upload key recorded after the upload: 1 fail; locked status check removed: 1 fail; ops supplied-trip check removed: 1 fail.
- `queuePod` reports an unsaved proof as saved: 2 fail (offlinePod, DriverManifest); DriverManifest offline guard removed: 1 fail; network guard removed: 1 fail; exception action clear removed: 1 fail.

## Open items

- **Other Driver includes return the whole row.** `findOne` now names only the driver fields a waybill view needs. These still include `driver: true` and return every Driver column, including `driverPin` (a hash) and `activeSessionId`: `shipments.service.ts` (list), `collections.service.ts` (two), `manifests.service.ts`, `dashboard.service.ts`, `auth.service.ts` (login path). Most are tenant-office views, but each needs the same allowlist review. Separate follow-up, not changed in this round.
- **Replayed proof with no stored capture** (rule 10): see the open decision there. Schema change and offline-queue contract change, needs a decision.
- Legacy offline proofs with no `shipmentId` (queued before proofs named their trip) are HELD on the device as `NEEDS_TRIP`. They are never sent, never discarded, and never attached to the current holder: the trip they were for cannot be verified from the queue. Reconciling them needs a decided, verified step (operations, or a server check of the original trip). Until then the driver app shows them as held, and only to the driver who captured them. Another driver on the same device keeps the evidence stored but does not see it. A held row with no driver recorded is shown to nobody.
- Refused offline proofs (`flowops_pod_rejected` in the main frontend) are no longer capped at the newest 20, which silently dropped the oldest evidence. The refusal record is written before the proof leaves the queue. If storage cannot take the record, the proof stays queued and is refused again on the next replay, rather than being lost unrecorded. The main frontend's offline queue is still keyed by the device, not the waybill: that is a separate decision.
- Office PATCH to `DELIVERED` still completes every LIVE shipment of the waybill, as it did before. It is an operations action, not a driver proof. Refusing a duplicate there is a follow-up decision.

- Legacy stale LIVE shipments: failed attempts recorded before failed attempts closed their shipment can still leave one LIVE on a FAILED_DELIVERY waybill. Such a waybill cannot be reattempted (409) until that row is repaired. The repair is a separate, explicit, reviewed step; it is not done by the reattempt path.

1. **No database-level uniqueness.** A partial unique index (one live shipment per waybill) is not added. Existing rows may already hold duplicates, and the migration would fail on them. It needs a read-only preflight of production-shaped data, then a separate migration with its own go-ahead. Until then, the guard is application-level.
2. **Locks protect only writers that take them.** Every shipment writer in `backend/src` is listed above. Any new writer must follow rule 5.
3. **Not verified against a real database.** The unit tests use fakes. Lock behaviour under concurrency is not exercised here. The engine-backed integration suite cannot run in this environment.
4. **Driver-portal collect is not compliance-gated** (see above). Decision needed: record custody regardless, or refuse and route to ops.
5. **EPOD re-check is strict for ops captures too.** An ops capture that races a reassignment returns 409 and must be retried. This is deliberate: it is safe, and the retry is cheap.
