/**
 * Pure helpers for the staff return-link controls. Kept out of the component file so that file
 * exports only the component (react-refresh).
 */

/** Roles the server allows to revoke a return link. DISPATCH may reissue but not revoke. Keep in step with dispatch.controller.ts. */
export const REVOKE_ROLES = ["ADMIN", "COMPANY_ADMIN", "MANAGER"] as const;

export type ReturnLinkResult = {
  url?: string;
  sent: boolean;
  reason?: string;
  revoked?: boolean;
};

const REASON_TEXT: Record<string, string> = {
  "not-delivered": "Only a delivered parcel can have a return link.",
  "no-delivery-time": "The delivery time is missing, so the return window cannot be worked out.",
  "outside-window": "The return window has closed.",
  "returns-not-enabled": "Returns are not enabled for this company.",
  "no-recipient-email": "The recipient has no email address on file, so nothing was sent.",
  "send-failed": "The email could not be sent. Copy the link below and send it another way.",
};

export function describeReturnLinkResult(action: "reissue" | "revoke", result: ReturnLinkResult): string {
  const why = REASON_TEXT[result.reason ?? ""] ?? "The return link was not sent.";
  if (result.sent) return action === "revoke" ? "Old link revoked. Replacement sent to the recipient." : "Return link sent to the recipient.";
  return action === "revoke" ? `Old link revoked. ${why}` : why;
}

/**
 * Request options for the revoke call. The transport must not replay it on a transient failure: the
 * server may already have rotated the link, and a second revoke would invalidate the replacement that
 * was just emailed. The marker is read by the response interceptor in api/client.ts.
 */
export const REVOKE_REQUEST_CONFIG = { ...({ _noAutoRetry: true } as object) };
