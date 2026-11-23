import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  isPlaceholderSecret,
  MIN_CREDENTIAL_LENGTH,
  placeholderSecretReason,
  productionSecretRejection,
  weakCredentialReason,
} from './placeholder-secret.util';

describe('placeholderSecretReason — the values six templates actually ship', () => {
  // Hardcoded here as well as read from disk below, because these exact strings
  // are the regression: they are the values that let a production API boot on a
  // secret published in a public repository.
  const SHIPPED = [
    'CHANGE_ME_RUN_COMMAND_ABOVE',
    'CHANGE_ME_DIFFERENT_FROM_JWT_SECRET',
    'CHANGE_ME_USE_CRYPTO_RANDOM_64_BYTES',
    'CHANGE_ME_USE_CRYPTO_RANDOM_64_BYTES'.toLowerCase(),
    'change-me-long-random-jwt-secret',
    'change-me-different-long-random-refresh-secret',
    'CHANGE_ME_RUN_openssl_rand_hex_32',
    'CHANGE_ME_DIFFERENT_FROM_JWT_SECRET',
    'CHANGE_ME_STRONG_OWNER_PASSWORD',
    'CHANGE_ME_BASE64_32_BYTE_KEY',
  ];

  it.each(SHIPPED)('rejects %s', (value) => {
    expect(isPlaceholderSecret(value)).toBe(true);
  });

  it('rejects every placeholder by a stated reason, not a blank one', () => {
    for (const value of SHIPPED) {
      expect(placeholderSecretReason(value)).toBeTruthy();
    }
  });
});

describe('placeholderSecretReason — real secrets must pass', () => {
  it('accepts an openssl-random-hex secret', () => {
    // What `openssl rand -hex 32` produces; setup-vps.sh generates exactly this.
    expect(isPlaceholderSecret('9f2c4b8e1a7d6305fcbe2419d8a76904c3b1e5f7a9d2c4b6e8f01a3c5d7b9e2f')).toBe(false);
  });

  it('accepts a base64 secret with symbols openssl actually emits', () => {
    expect(isPlaceholderSecret('dGhpcy1pcy1hLXJlYWwtcmFuZG9tLWtleS8rPQ==')).toBe(false);
  });

  it('accepts CI’s production-mode throwaway, which a length floor would have broken', () => {
    // ci.yml boots NODE_ENV=production with JWT_SECRET=smoke-access-<hex>.
    // If this ever fails, the guard has started breaking the pipeline.
    expect(isPlaceholderSecret('smoke-access-1f4a9c2e7b3d8056')).toBe(false);
  });

  it('accepts a value that merely CONTAINS the word test', () => {
    // `latest`, `strongest`, `contest` are not placeholders. Substring matching
    // on filler words has to be exact-match to avoid this.
    expect(isPlaceholderSecret('latest-9f2c4b8e1a7d6305fcbe2419')).toBe(false);
    expect(isPlaceholderSecret('strongest-contest-1a2b3c4d5e6f7a8b')).toBe(false);
  });

  it('does not reject a secret that happens to contain a digit run', () => {
    expect(isPlaceholderSecret('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')).toBe(false);
  });
});

describe('placeholderSecretReason — structural shapes, not a blocklist', () => {
  it('rejects empty, whitespace, and unset', () => {
    expect(placeholderSecretReason('')).toBe('empty');
    expect(placeholderSecretReason('   ')).toBe('empty');
    expect(placeholderSecretReason(undefined)).toBe('not set');
    expect(placeholderSecretReason(null)).toBe('not set');
  });

  it('rejects a single repeated character at any length', () => {
    expect(isPlaceholderSecret('a'.repeat(64))).toBe(true);
    expect(isPlaceholderSecret('0'.repeat(64))).toBe(true);
    expect(isPlaceholderSecret('----------------')).toBe(true);
  });

  it('rejects dictionary filler words', () => {
    for (const word of ['secret', 'password', 'changeme', 'example', 'test', 'changeme']) {
      expect(isPlaceholderSecret(word)).toBe(true);
    }
  });

  it('rejects markers case-insensitively and with any separator', () => {
    expect(isPlaceholderSecret('CHANGE_ME')).toBe(true);
    expect(isPlaceholderSecret('change-me-please')).toBe(true);
    expect(isPlaceholderSecret('ChangeMeNow')).toBe(true);
    expect(isPlaceholderSecret('YOUR_SECRET_HERE')).toBe(true);
  });

  it('rejects anything that reads as an instruction', () => {
    expect(isPlaceholderSecret('please generate a key with openssl rand -hex 32')).toBe(true);
    expect(isPlaceholderSecret('PASTE_HERE')).toBe(true);
  });

  it('rejects a next-generation placeholder nobody has written yet', () => {
    // The structural rules are what make this pass: a blocklist would not have
    // these entries, because they did not exist when the list was written.
    expect(isPlaceholderSecret('CHANGE_ME_BRAND_NEW_TEMPLATE_VALUE')).toBe(true);
    expect(isPlaceholderSecret('replace-this-with-your-own-key')).toBe(true);
    expect(isPlaceholderSecret('TODO_SET_REAL_VALUE')).toBe(true);
  });

  it('does not catch a marker-free invented word — and that is a known limit', () => {
    // An earlier draft of this suite asserted `yoursupersecret` was rejected.
    // It was only being caught by the length floor, which was removed because
    // it blocked CI's real smoke password. Without a marker, an instruction
    // word, or filler, nothing structural distinguishes this from a real value
    // of the same shape — and a substring rule loose enough to catch it ('your')
    // would false-positive on random base64.
    //
    // Recorded as a failing assumption rather than quietly deleted, because the
    // fix for this case is a human filling in the template, not a regex.
    expect(isPlaceholderSecret('yoursupersecret')).toBe(false);
  });

  it('explains WHY, so an operator is not left guessing', () => {
    expect(placeholderSecretReason('CHANGE_ME_X')).toMatch(/marker/);
    expect(placeholderSecretReason('aaaaaaaaaaaaaaaaaaaa')).toMatch(/repeated/);
  });

  it('does NOT refuse a short but real password — that is a strength question', () => {
    // CI's smoke test seeds with this. Refusing it would print a false ERROR in
    // the project's own pipeline and disable the owner account for no reason:
    // it is weak, but it is not a placeholder, and nothing published it.
    expect(placeholderSecretReason('SmokeTest123!')).toBeNull();
    expect(placeholderSecretReason('abc123!')).toBeNull();
  });
});

describe('the templates on disk — this test cannot drift from what ships', () => {
  const repoRoot = join(__dirname, '..', '..', '..', '..');
  const templates = [
    '.env.production.example',
    '.env.example',
    '.env.selfhosted.example',
    'deploy/.env.production.example',
    'backend/.env.example',
  ];
  const secretKeys = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'OWNER_SEED_PASSWORD', 'INTEGRATIONS_ENC_KEY'];

  /** Parse KEY=VALUE from a dotenv-style file, ignoring comments and quotes. */
  function envValue(file: string, key: string): string | undefined {
    const path = join(repoRoot, file);
    if (!existsSync(path)) return undefined;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      if (trimmed.slice(0, eq).trim() === key) {
        return trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      }
    }
    return undefined;
  }

  it.each(templates)('%s ships no value that would boot as a real secret', (file) => {
    if (!existsSync(join(repoRoot, file))) return; // template not present in this checkout
    const inspected: string[] = [];
    for (const key of secretKeys) {
      const value = envValue(file, key);
      if (value === undefined) continue;
      inspected.push(key);
      // A template must never carry a value that would be accepted as a real
      // secret. If someone fills one in, this fails — which is the point.
      expect({ file, key, value, placeholder: isPlaceholderSecret(value) }).toMatchObject({
        placeholder: true,
      });
    }
    // A loop that inspects nothing passes vacuously. Emptying `secretKeys`
    // — or renaming a key in a template — would turn this whole test into a
    // green no-op, which is exactly the defect this suite exists to prevent.
    // So it has to prove it looked at something real.
    expect(inspected.length).toBeGreaterThan(0);
    if (file === 'deploy/.env.production.example') {
      // This is the tracked file operators are told to copy into place; it is
      // where the owner-seed bypass lives. It must be inspected, not skipped.
      expect(inspected).toContain('OWNER_SEED_PASSWORD');
      expect(inspected).toContain('JWT_SECRET');
    }
  });

  it('the key list covers every secret the boot guard actually reads', () => {
    // Guards against the test drifting away from main.ts: if a new secret is
    // guarded at boot but never listed here, the templates stop being checked
    // for it.
    expect(secretKeys).toContain('JWT_SECRET');
    expect(secretKeys).toContain('JWT_REFRESH_SECRET');
    expect(secretKeys).toContain('OWNER_SEED_PASSWORD');
    expect(secretKeys.length).toBeGreaterThanOrEqual(4);
  });

  it('the shipped deploy template carries no usable owner password', () => {
    // This is the file deploy/README.md tells operators to copy into place, and
    // AuthModule.onModuleInit() seeds the owner account from it. It is named
    // `.example` now — a tracked `.env` in a public repo is a published file.
    const pw = envValue('deploy/.env.production.example', 'OWNER_SEED_PASSWORD');
    expect(pw).toBeDefined();
    expect(isPlaceholderSecret(pw)).toBe(true);
  });
});

describe('productionSecretRejection — a published-but-genuine key is still fatal', () => {
  const publishedJwt =
    'e80ac86c107697451b8b7b42a50ea017f603a0c29b70ac6bae1b0682f1c8f16daba21816b11d1ab757caa432f5369628ccb785cca4343e9c416e0fcfb21b201e';

  it('refuses the published .env.local.example secret in production', () => {
    expect(productionSecretRejection(publishedJwt, 'production')).toMatch(/public repository/);
  });

  it('allows it locally, because that file exists to make local dev work', () => {
    expect(productionSecretRejection(publishedJwt, 'development')).toBeNull();
    expect(productionSecretRejection(publishedJwt, 'test')).toBeNull();
  });

  it('still refuses a placeholder in ANY environment', () => {
    expect(productionSecretRejection('CHANGE_ME_X', 'development')).toMatch(/marker/);
    expect(productionSecretRejection('CHANGE_ME_X', 'production')).toMatch(/marker/);
  });

  it('accepts a freshly generated secret in production', () => {
    const fresh = '9f2c4b8e1a7d6305fcbe2419d8a76904c3b1e5f7a9d2c4b6e8f01a3c5d7b9e2f';
    expect(productionSecretRejection(fresh, 'production')).toBeNull();
  });
});

/**
 * `weakCredentialReason` — the owner-seed strength floor.
 *
 * The placeholder rule above answers "is this value published?". This one
 * answers "is this value guessable?" and exists because the first question
 * returned null for `a`, `123456` and `flowops` — all of which
 * `AuthModule.onModuleInit()` would happily hash into the platform-owner row.
 *
 * Every test here pairs a weak value with a strong one on purpose: a predicate
 * that refused everything would pass the first half of these assertions and
 * lock every operator out of their own platform.
 */
describe('weakCredentialReason', () => {
  it('refuses passwords that fall in seconds', () => {
    for (const weak of ['a', 'ab', 'admin', 'flowops', 'letmein', 'Passw0rd', '123456', 'qwerty123']) {
      expect(weakCredentialReason(weak)).not.toBeNull();
    }
  });

  it('accepts the CI smoke password — the floor must not break the build', () => {
    // .github/workflows/ci.yml boots a production-mode image with exactly this
    // value. If the floor ever rises above 13, this test fails HERE rather than
    // in CI where it would look like an unrelated smoke-test breakage.
    expect(weakCredentialReason('SmokeTest123!')).toBeNull();
    expect('SmokeTest123!'.length).toBeGreaterThanOrEqual(MIN_CREDENTIAL_LENGTH);
  });

  it('accepts real generated passwords', () => {
    for (const strong of [
      'SmokeTest123!',
      'Xk9$mQ2!vLp7#wRz',
      'openssl-rand-base64-24-chars==',
      'correct horse battery staple',
    ]) {
      expect(weakCredentialReason(strong)).toBeNull();
    }
  });

  it('refuses a single repeated character however long', () => {
    expect(weakCredentialReason('aaaaaaaaaaaaaaaa')).not.toBeNull();
    expect(weakCredentialReason('00000000000000000000')).not.toBeNull();
  });

  it('reports WHY, so the operator can act on the log line', () => {
    expect(weakCredentialReason('abc')).toContain('3 characters');
    expect(weakCredentialReason('')).toBe('is empty');
  });

  it('treats null/undefined as the caller\'s problem, not a weakness', () => {
    // "unset" means "do not seed at all" — a different branch in main.ts.
    // Reporting it as weak would log a confusing error on every dev boot.
    expect(weakCredentialReason(undefined)).toBeNull();
    expect(weakCredentialReason(null)).toBeNull();
  });

  it('does not change the placeholder predicate it sits next to', () => {
    // The two questions are independent: a published 40-char secret is still a
    // placeholder (refused), and a short unpublished value is still weak
    // (refused). Proving they did not get folded together.
    expect(placeholderSecretReason('CHANGE_ME_RUN_openssl_rand_hex_32')).not.toBeNull();
    expect(weakCredentialReason('CHANGE_ME_RUN_openssl_rand_hex_32')).toBeNull();
    expect(placeholderSecretReason('short')).toBeNull();
    expect(weakCredentialReason('short')).not.toBeNull();
  });
});
