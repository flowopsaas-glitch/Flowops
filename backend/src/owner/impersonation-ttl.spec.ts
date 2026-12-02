import { JwtService } from '@nestjs/jwt';
import { IMPERSONATION_TTL, IMPERSONATION_TTL_MINUTES } from './owner.service';

/**
 * Impersonation is the most privileged token the system mints: it acts as a
 * tenant ADMIN inside someone else's data. It was also the longest-lived, at
 * 8 hours, while the comment above the method promised "a 30-minute expiry".
 * Neither statement was true of the other.
 */
describe('impersonation token lifetime', () => {
  it('is the same 15 minutes as every other access token', () => {
    expect(IMPERSONATION_TTL).toBe('15m');
    expect(IMPERSONATION_TTL_MINUTES).toBe(15);
  });

  it('the reported minutes match the signed token', () => {
    // Two representations of one number: if they drift, an operator is told the
    // token lasts longer (or shorter) than it does.
    const jwt = new JwtService({ secret: 's3cret-for-test' });
    const token = jwt.sign({ sub: 'u1' }, { secret: 's3cret-for-test', expiresIn: IMPERSONATION_TTL as '15m' });
    const decoded = jwt.decode(token) as { exp: number; iat: number };
    expect((decoded.exp - decoded.iat) / 60).toBe(IMPERSONATION_TTL_MINUTES);
  });

  it('is shorter than the 8 hours it replaced', () => {
    expect(IMPERSONATION_TTL_MINUTES).toBeLessThan(8 * 60);
  });
});
