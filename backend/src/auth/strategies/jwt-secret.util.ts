import { ConfigService } from '@nestjs/config';

/**
 * Read the key a Passport JWT strategy will sign against, or refuse to start.
 *
 * WHY THIS EXISTS
 * ---------------
 * Both strategies were constructed with:
 *
 *     secretOrKey: config.get<string>('JWT_SECRET')
 *
 * `config.get` is typed `string | undefined`, which passport-jwt's
 * `StrategyOptionsWithoutRequest` rejects — that is the TS2345 this replaces.
 * But the type error was the smaller half of the problem:
 *
 *   - `main.ts` only EXITS for a missing/placeholder `JWT_SECRET` when
 *     NODE_ENV is production. In development it warns and carries on, which is
 *     deliberate (so `cp .env.example .env && npm run start:dev` works).
 *   - So in development the strategy really could be constructed with
 *     `secretOrKey: undefined`. passport-jwt then throws from deep inside its
 *     own constructor, on a line that names neither the variable nor the fix.
 *     A developer sees a stack trace about `secretOrKey` and has to infer that
 *     the remedy is an environment variable.
 *
 * Refusing here turns that into one sentence naming the variable, the command
 * that produces it, and the consequence of not setting it. The check runs at
 * construction, which is module init — before any route is served — so there is
 * no window in which the API accepts traffic it cannot verify.
 *
 * It cannot weaken the production guard: `main.ts` already exits first, so this
 * only ever fires for the development case that previously limped.
 */
export function requireJwtSecret(config: ConfigService, key = 'JWT_SECRET'): string {
  const value = config.get<string>(key);
  const trimmed = typeof value === 'string' ? value.trim() : '';

  if (trimmed === '') {
    throw new Error(
      `${key} is not set (or is blank), so the JWT strategy cannot verify a ` +
        'single token. Refusing to start. Set it in your environment, e.g. ' +
        `${key}=$(openssl rand -hex 32). In development a value from ` +
        '.env.example is fine as long as it is not one of the published ' +
        'placeholders.',
    );
  }

  return trimmed;
}
