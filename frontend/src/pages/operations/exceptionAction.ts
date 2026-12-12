/**
 * Records an exception action on a waybill and refreshes the exception queue.
 *
 * Resolves true when the server recorded the action, and false when it refused it.
 * A failed refresh AFTER a recorded action still resolves true, with a message saying the
 * action was recorded. The caller must not treat a recorded action as refused.
 */
export type ExceptionActionIo<T> = {
  post: (url: string, body: unknown) => Promise<unknown>;
  get: (url: string) => Promise<unknown>;
  setSla: (sla: T) => void;
  setError: (message: string) => void;
};

export async function recordExceptionAction<T>(
  waybillId: string,
  action: string,
  reattempt: { driverId: string; reason: string; expectedAttemptCount: number } | undefined,
  io: ExceptionActionIo<T>,
): Promise<boolean> {
  // A new attempt clears the last one's refusal, so a corrected form does not keep showing it.
  io.setError("");
  try {
    await io.post(`/waybills/${waybillId}/exception-action`, {
      action,
      note: `Action selected from operations exception queue: ${action}`,
      ...(reattempt ? { reattempt } : {}),
    });
  } catch (e: unknown) {
    io.setError(e instanceof Error && e.message ? e.message : "Could not record exception action");
    return false;
  }
  try {
    const raw = (await io.get("/operations/exception-sla")) as { data?: T } | T;
    io.setSla(unwrapData<T>(raw));
  } catch {
    io.setError("Action recorded, but the exception queue did not refresh. Reload to see the latest state.");
  }
  return true;
}

function unwrapData<T>(raw: { data?: T } | T): T {
  if (raw && typeof raw === "object" && "data" in raw && (raw as { data?: T }).data != null) {
    return (raw as { data: T }).data;
  }
  return raw as T;
}
