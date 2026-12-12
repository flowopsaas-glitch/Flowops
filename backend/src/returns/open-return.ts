/**
 * One open return per parcel, whichever path opened it: the customer's public request or a staff
 * create. A return is open until it is cancelled, completed, or rejected. A rejection is final, as
 * in the common returns platforms, so a rejected return no longer blocks a new request for the same
 * parcel while the parcel is still returnable. Both paths use the one lock key below and the one
 * status list, so they serialise on the parcel and cannot drift apart.
 */
export const CLOSED_RETURN_STATUSES = ['CANCELLED', 'COMPLETED', 'REJECTED'] as const;

/** The advisory-lock key for a parcel's open-return check. Take it before the check, in the same transaction. */
export const openReturnLockKey = (waybillId: string): string => `return-open:${waybillId}`;
