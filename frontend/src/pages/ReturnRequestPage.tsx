import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useParams, Link } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Loader2, Package, RotateCcw } from "lucide-react";
import api, { ApiError } from "../api/client";

/**
 * Public return request page, reached from the link the company sends (or
 * prints) for a delivered parcel: `/returns/:returnToken`.
 *
 * The token is the only credential. It is read from the URL, held in memory,
 * and sent only to the two returns-portal endpoints. The page never reads or
 * writes it to storage, and it never calls the tracking-number lookup.
 */

type ReturnContext = {
  trackingNumber: string;
  item: { description: string | null; weight: number | null };
  deliveredAt: string | null;
  company: { name: string; logo: string | null; color: string; phone: string | null };
  existingReturn: { status: string; createdAt: string } | null;
  canReturn: boolean;
  // Returned with HTTP 200 when the parcel is not delivered yet.
  error?: boolean;
  message?: string;
  status?: string;
};

type InitiateResult = {
  success?: boolean;
  error?: boolean;
  message?: string;
  nextSteps?: string;
  returnId?: string;
};

const RETURN_REASON_OPTIONS: { value: string; label: string }[] = [
  { value: "DAMAGED", label: "Arrived damaged" },
  { value: "DEFECTIVE", label: "Faulty or not working" },
  { value: "WRONG_ITEM", label: "Wrong item sent" },
  { value: "NOT_AS_DESCRIBED", label: "Not as described" },
  { value: "MISSING_PARTS", label: "Missing parts" },
  { value: "NO_LONGER_NEEDED", label: "No longer needed" },
  { value: "LATE_DELIVERY", label: "Arrived too late" },
  { value: "OTHER", label: "Something else" },
];

const MAX_DESCRIPTION = 1000;
const PHONE_SHAPE = /^\+?[0-9 ()-]+$/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validatePhone(value: string): string | null {
  const phone = value.trim();
  const digits = phone.replace(/\D/g, "");
  if (!phone || !PHONE_SHAPE.test(phone) || digits.length < 7 || digits.length > 15) {
    return "Enter a valid phone number so the company can reach you about the collection.";
  }
  return null;
}

function validateEmail(value: string): string | null {
  const email = value.trim();
  if (!email) return null;
  if (email.length > 254 || !EMAIL_SHAPE.test(email)) return "Enter a valid email address, or leave it blank.";
  return null;
}

const statusLabel = (status: string) =>
  status
    .toLowerCase()
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

export default function ReturnRequestPage() {
  const { returnToken } = useParams<{ returnToken: string }>();
  // Keyed by token: a different link is a fresh mount that starts in the loading state.
  return <ReturnRequestView key={returnToken ?? ""} returnToken={returnToken} />;
}

function ReturnRequestView({ returnToken }: { returnToken?: string }) {
  const [context, setContext] = useState<ReturnContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [invalidLink, setInvalidLink] = useState(false);
  // A failed load that is not a 404 (network, 429, 5xx) is not evidence the link is bad. It gets a
  // retry, not the "not valid" message, which would send the customer to ask for a new link.
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const [reason, setReason] = useState("");
  const [description, setDescription] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [method, setMethod] = useState<"PICKUP" | "DROPOFF">("PICKUP");
  const [fieldError, setFieldError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [result, setResult] = useState<InitiateResult | null>(null);

  useEffect(() => {
    if (!returnToken) return; // rendered as invalid below; no state update needed here
    let cancelled = false;
    api
      .get(`/returns-portal/return/${encodeURIComponent(returnToken)}`)
      .then((body: unknown) => {
        if (cancelled) return;
        const envelope = body as { data?: ReturnContext } | ReturnContext | null;
        const payload = (envelope && "data" in envelope && envelope.data ? envelope.data : envelope) as ReturnContext | null;
        // A refusal (for example, the company has no returns entitlement) has a message and no parcel.
        // It is shown as the refusal, not as an invalid link.
        if (!payload || (typeof payload.trackingNumber !== "string" && !payload.error)) {
          setInvalidLink(true);
          return;
        }
        setContext(payload);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const status = (err as { status?: number } | null)?.status;
        if (status === 404) setInvalidLink(true);
        else setLoadError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [returnToken, attempt]);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting || !returnToken) return; // a second tap while the first is in flight does nothing
    setSubmitError("");

    if (!reason) {
      setFieldError("Choose a reason for the return.");
      return;
    }
    const phoneError = validatePhone(phone);
    if (phoneError) {
      setFieldError(phoneError);
      return;
    }
    const emailError = validateEmail(email);
    if (emailError) {
      setFieldError(emailError);
      return;
    }
    setFieldError("");

    const body: Record<string, string> = {
      returnToken,
      reason,
      customerPhone: phone.trim(),
      preferredMethod: method,
    };
    if (description.trim()) body.description = description.trim();
    if (email.trim()) body.customerEmail = email.trim();

    setSubmitting(true);
    try {
      const res = (await api.post("/returns-portal/initiate", body)) as InitiateResult & { data?: InitiateResult };
      const payload: InitiateResult | undefined = res.data ?? res;
      if (payload?.error) {
        setSubmitError(payload.message || "This return could not be submitted.");
      } else {
        setResult(payload);
      }
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      setSubmitError(
        status === 404
          ? "This return link is no longer valid. Ask the company for a new one."
          : (err as Error)?.message || "This return could not be submitted. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const shell = (children: ReactNode) => (
    <div className="min-h-screen bg-slate-950 text-white">
      <main className="mx-auto max-w-xl px-5 py-10">{children}</main>
    </div>
  );

  // A missing token is an invalid link, decided during render rather than in the effect.
  const invalid = !returnToken || invalidLink || (!loading && !context && !loadError);

  if (loadError && !context) {
    return shell(
      <div role="alert" className="rounded-3xl border border-amber-400/30 bg-amber-500/10 p-6">
        <div className="mb-2 font-black">We could not load your return just now</div>
        <p className="mb-4 text-sm text-white/70">Your link has not expired. Please try again.</p>
        <button
          type="button"
          onClick={() => {
            setLoadError(false);
            setLoading(true);
            setAttempt((n) => n + 1);
          }}
          className="rounded-xl border border-white/20 bg-white/10 px-4 py-2 text-sm font-bold text-white hover:bg-white/15"
        >
          Try again
        </button>
      </div>,
    );
  }

  if (loading && !invalid) {
    return shell(
      <div className="flex items-center gap-3 text-white/60" role="status">
        <Loader2 className="h-5 w-5 animate-spin" /> Loading your return…
      </div>,
    );
  }

  if (invalid || !context) {
    return shell(
      <div role="alert" className="rounded-3xl border border-red-400/30 bg-red-500/10 p-6">
        <div className="mb-2 flex items-center gap-2 font-black">
          <AlertTriangle className="h-5 w-5" /> This return link is not valid
        </div>
        <p className="text-sm text-white/70">
          It may have expired or been copied incorrectly. Ask the company that sent your parcel for a new link.
        </p>
      </div>,
    );
  }

  // The server answers a parcel that is not delivered yet with a refusal, not a parcel: no company,
  // no item. It is shown on its own, before anything reads those fields.
  if (context.error) {
    return shell(
      <div role="alert" className="rounded-3xl border border-amber-400/30 bg-amber-500/10 p-6">
        <div className="mb-2 font-black">Returns are not available for this parcel</div>
        <p className="text-sm text-white/70">{context.message || "A return cannot be started for this parcel yet."}</p>
      </div>,
    );
  }

  const header = (
    <div className="mb-6 flex items-center gap-3">
      {context.company.logo ? (
        <img src={context.company.logo} alt="" className="h-10 w-10 rounded-xl object-contain" />
      ) : (
        <span
          className="flex h-10 w-10 items-center justify-center rounded-xl"
          style={{ backgroundColor: context.company.color }}
          aria-hidden="true"
        >
          <Package className="h-5 w-5" />
        </span>
      )}
      <div>
        <p className="text-xs uppercase tracking-widest text-white/40">Returns</p>
        <p className="font-black">{context.company.name}</p>
      </div>
    </div>
  );

  const orderCard = (
    <div className="mb-6 rounded-3xl border border-white/10 bg-white/5 p-5 text-sm">
      <p className="text-white/50">Parcel</p>
      <p className="font-mono font-bold">{context.trackingNumber}</p>
      {context.item.description ? <p className="mt-2 text-white/80">{context.item.description}</p> : null}
      {context.deliveredAt ? (
        <p className="mt-2 text-white/50">Delivered {new Date(context.deliveredAt).toLocaleDateString("en-ZA")}</p>
      ) : null}
    </div>
  );

  if (result) {
    return shell(
      <>
        {header}
        <div role="status" className="rounded-3xl border border-emerald-400/30 bg-emerald-500/10 p-6">
          <div className="mb-2 flex items-center gap-2 font-black">
            <CheckCircle2 className="h-5 w-5" /> Return request received
          </div>
          <p className="text-sm text-white/80">
            {result.message || "Your return request has been submitted."}
          </p>
          {result.nextSteps ? <p className="mt-3 text-sm text-white/60">{result.nextSteps}</p> : null}
          {result.returnId ? (
            <p className="mt-4 text-xs text-white/40">Reference: {result.returnId}</p>
          ) : null}
        </div>
      </>,
    );
  }

  if (context.existingReturn) {
    return shell(
      <>
        {header}
        {orderCard}
        <div role="status" className="rounded-3xl border border-white/10 bg-white/5 p-6 text-sm">
          <p className="font-bold">A return is already in progress</p>
          <p className="mt-1 text-white/70">
            Status: {statusLabel(context.existingReturn.status)}. Requested{" "}
            {new Date(context.existingReturn.createdAt).toLocaleDateString("en-ZA")}.
          </p>
          {context.company.phone ? (
            <p className="mt-3 text-white/50">Questions? Call {context.company.phone}.</p>
          ) : null}
        </div>
      </>,
    );
  }

  return shell(
    <>
      {header}
      {orderCard}
      <h1 className="mb-1 flex items-center gap-2 text-xl font-black">
        <RotateCcw className="h-5 w-5" /> Request a return
      </h1>
      <p className="mb-6 text-sm text-white/50">
        Tell us why, and how we can reach you about collection.
      </p>

      <form onSubmit={handleSubmit} noValidate className="space-y-5" aria-label="Return request">
        <div>
          <label htmlFor="return-reason" className="mb-1 block text-sm font-bold">
            Reason <span className="text-red-300">*</span>
          </label>
          <select
            id="return-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm"
          >
            <option value="">Choose a reason</option>
            {RETURN_REASON_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="return-description" className="mb-1 block text-sm font-bold">
            Details <span className="font-normal text-white/40">(optional)</span>
          </label>
          <textarea
            id="return-description"
            value={description}
            maxLength={MAX_DESCRIPTION}
            onChange={(e) => setDescription(e.target.value)}
            rows={4}
            className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm"
          />
          <p className="mt-1 text-right text-xs text-white/40">
            {description.length}/{MAX_DESCRIPTION}
          </p>
        </div>

        <div>
          <label htmlFor="return-phone" className="mb-1 block text-sm font-bold">
            Phone <span className="text-red-300">*</span>
          </label>
          <input
            id="return-phone"
            type="tel"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm"
          />
        </div>

        <div>
          <label htmlFor="return-email" className="mb-1 block text-sm font-bold">
            Email <span className="font-normal text-white/40">(optional)</span>
          </label>
          <input
            id="return-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm"
          />
        </div>

        <fieldset>
          <legend className="mb-2 text-sm font-bold">How should we collect it?</legend>
          <div className="flex gap-3 text-sm">
            <label className="flex items-center gap-2">
              <input type="radio" name="method" checked={method === "PICKUP"} onChange={() => setMethod("PICKUP")} />
              Collect from me
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="method" checked={method === "DROPOFF"} onChange={() => setMethod("DROPOFF")} />
              I will drop it off
            </label>
          </div>
        </fieldset>

        {fieldError ? (
          <p role="alert" className="text-sm text-red-300">
            {fieldError}
          </p>
        ) : null}
        {submitError ? (
          <p role="alert" className="text-sm text-red-300">
            {submitError}
          </p>
        ) : null}

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-2xl bg-white px-6 py-3 text-sm font-black text-slate-950 disabled:opacity-60"
        >
          {submitting ? "Submitting…" : "Submit return request"}
        </button>
      </form>

      <p className="mt-8 text-center text-xs text-white/30">
        <Link to="/" className="underline">FlowOps</Link>
      </p>
    </>,
  );
}
