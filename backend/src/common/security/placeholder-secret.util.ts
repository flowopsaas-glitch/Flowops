/**
 * Are we about to authenticate production with a value published in the repo?
 *
 * THE HOLE THIS CLOSES
 * --------------------
 * `main.ts` validates secrets at startup, and that check is good work — but it
 * asks only whether a secret is *present* and whether the two JWT secrets
 * differ. It never asks whether the value is a REAL secret. Every template in
 * this repo ships literal placeholders, and two of them are meaningfully
 * distinct strings:
 *
 *   .env.production.example   JWT_SECRET=CHANGE_ME_RUN_COMMAND_ABOVE
 *   .env.example              JWT_SECRET=CHANGE_ME_USE_CRYPTO_RANDOM_64_BYTES
 *   .env.selfhosted.example   JWT_SECRET=change-me-long-random-jwt-secret
 *   deploy/.env.production    JWT_SECRET=CHANGE_ME_RUN_openssl_rand_hex_32
 *
 * So `JWT_SECRET` and `JWT_REFRESH_SECRET` are both non-empty and both
 * different: every existing guard passes. An API booted on those values signs
 * real access tokens with a string that is sitting in a public git repository,
 * which anyone can read and then mint their own.
 *
 * There is a second, sharper consequence. `deploy/.env.production` is a
 * TRACKED, PUBLIC file — not an example — and `deploy/README.md` tells the
 * operator to copy it into place. It ships:
 *
 *   OWNER_SEED_EMAIL=flowopsaas@gmail.com
 *   OWNER_SEED_PASSWORD=CHANGE_ME_STRONG_OWNER_PASSWORD
 *
 * `AuthModule.onModuleInit()` seeds the owner account from those on first boot.
 * If the installer's `sed` did not run, the platform-owner account is created
 * with a password documented in the repo. That is an authentication bypass, not
 * a misconfiguration.
 *
 * WHY "SHAPE" AND NOT A LIST OF KNOWN STRINGS
 * ------------------------------------------
 * Six templates spell the placeholder six ways, and the next one will spell it
 * a seventh. A blocklist of exact strings is a list that will be one entry out
 * of date forever. So the rule is structural: a secret is a placeholder if it
 * is empty, contains a well-known marker, is made of repeated filler, or has
 * the shape of an instruction ("generate one with openssl rand ...") rather
 * than the shape of a random key.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 * ----------------------------------
 * No entropy or length floor. CI boots a production-mode API with
 * `JWT_SECRET=smoke-access-<hex>` and `OWNER_SEED_PASSWORD=SmokeTest123!`, both
 * legitimate throwaways that a length rule would have blocked. Strength is a
 * separate question, answered with a warning in `main.ts`. This predicate
 * refuses only values that are not secrets at all — placeholders, instructions,
 * and strings already published in this repository.
 */

/** Markers that appear in a placeholder and in nothing a person would choose. */
const PLACEHOLDER_MARKERS: readonly string[] = [
  'change_me',
  'change-me',
  'changeme',
  'replace_me',
  'replace-me',
  'fill_me',
  'fill-me',
  // The next template will say "replace this with..." or "set a real value"
  // rather than "change me". Enumerating only today's wording is how a
  // blocklist rots, so the whole replace/change-this family is a marker.
  'replace_this',
  'replace-this',
  'replace_with',
  'replace-with',
  'change_this',
  'change-this',
  'set_real',
  'set-real',
  'real_value',
  'real-value',
  'your_secret',
  'your-secret',
  'your_secret_here',
  'insert_secret',
  'todo',
  'placeholder',
  'xxx',
  'dummy',
];

/**
 * Words that describe HOW to produce a secret. A real key never contains them;
 * a template instruction almost always does (`CHANGE_ME_RUN_COMMAND_ABOVE`).
 */
const INSTRUCTION_WORDS: readonly string[] = [
  'run_command',
  'run_openssl',
  'openssl',
  'generate',
  'generated',
  'crypto_random',
  'random_bytes',
  'command_above',
  'paste_here',
  'copy_here',
];

/** Filler strings — including the bare word "secret", which no real key contains. */
const FILLER_VALUES: readonly string[] = [
  'secret',
  'password',
  'changeme',
  'example',
  'test',
  'sample',
  'value',
  'fixme',
];

/**
 * Is `value` a placeholder rather than a secret?
 *
 * Returns the reason as a string when it is, and `null` when it is not, so the
 * caller can put the reason in the log instead of guessing why boot failed.
 */
export function placeholderSecretReason(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return 'not set';
  const raw = String(value);
  const trimmed = raw.trim();
  if (trimmed === '') return 'empty';

  const lower = trimmed.toLowerCase();

  if (PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker))) {
    return 'contains a placeholder marker';
  }
  if (INSTRUCTION_WORDS.some((word) => lower.includes(word))) {
    return 'reads as an instruction, not a key';
  }
  if (FILLER_VALUES.includes(lower)) {
    return 'is a dictionary filler word';
  }
  // One character repeated ("aaaaaaaa...", "0000...") is filler regardless of
  // length — six templates, and the next one may pad to any length it likes.
  if (/^(.)\1+$/.test(trimmed)) {
    return 'is a single repeated character';
  }
  // NOTE: no length floor here, deliberately.
  //
  // An earlier version refused anything under 16 characters. CI boots a
  // production-mode API with OWNER_SEED_PASSWORD="SmokeTest123!" — 13
  // characters, a real password, and not a placeholder. The guard disabled
  // seeding and logged an ERROR in the project's own smoke test, for a value
  // nobody had published. A control that fires on the safe path teaches people
  // to ignore it, and this one would have been ignored by exactly the people
  // who read logs.
  //
  // "Too short to be safe" is a STRENGTH problem and belongs in a warning
  // (main.ts warns below 32 characters for JWT secrets in production), not in a
  // placeholder test that refuses to boot. Being wrong about strength is a false
  // positive; being wrong about a published value is a shipped backdoor. Keep
  // this predicate to the second question only.
  return null;
}

/**
 * Values that look like real keys but are COMMITTED TO THIS PUBLIC REPOSITORY.
 *
 * A shape rule cannot catch these — they are genuine random strings. But they
 * are published, so anyone can read them, which makes them exactly as
 * dangerous as `CHANGE_ME`. This list is deliberately short and specific: it is
 * not an attempt to enumerate placeholders (the structural rules above do
 * that), it is a register of values that are already public knowledge.
 *
 * Refused only when running in production — a local developer copying
 * `.env.local.example` gets a working stack, which is what that file is for.
 */
const PUBLISHED_DEV_SECRETS: readonly string[] = [
  // .env.local.example — committed in this public repo, labelled "LOCAL MACHINE".
  'e80ac86c107697451b8b7b42a50ea017f603a0c29b70ac6bae1b0682f1c8f16daba21816b11d1ab757caa432f5369628ccb785cca4343e9c416e0fcfb21b201e',
  '5d34f5ebed6201e6d72046cc22dcd1d6f333f884b53a47053aab9de77026e5d0d78eebf43173f28d50d9954fc2991dec7aad06e3f8d68845a824f6359ee505eb',
];

/**
 * Reason a value must not be used in production, or null.
 *
 * `env` is passed so the published-value rule can be scoped to production: a
 * value that is merely *public* is acceptable locally and fatal in production.
 */
export function productionSecretRejection(
  value: string | undefined | null,
  env: string | undefined | null,
): string | null {
  const placeholder = placeholderSecretReason(value);
  if (placeholder !== null) return placeholder;
  const isProduction = String(env ?? '').toLowerCase() === 'production';
  if (isProduction && PUBLISHED_DEV_SECRETS.includes(String(value).trim())) {
    return 'is committed to this public repository';
  }
  return null;
}

/** Convenience predicate for callers that only need the boolean. */
export function isPlaceholderSecret(value: string | undefined | null): boolean {
  return placeholderSecretReason(value) !== null;
}
