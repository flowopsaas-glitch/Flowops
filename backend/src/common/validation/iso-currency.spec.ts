import 'reflect-metadata';
import { OPERATING_CURRENCY_CODES } from './iso-currency';

/**
 * Pins the currency list the African onboarding depends on. If one of these
 * is dropped, a tenant in that market could not be drafted.
 */
describe('OPERATING_CURRENCY_CODES', () => {
  it.each([
    'ZAR', 'NGN', 'KES', 'GHS', 'EGP', 'MAD', 'TZS', 'UGX', 'ETB', 'RWF', 'ZMW', 'BWP', 'MUR', 'MZN',
    'NAD', 'LSL', 'SZL', 'AOA', 'DZD', 'TND', 'LYD', 'XAF', 'XOF', 'ZWG', 'USD', 'EUR', 'GBP',
  ])('includes %s', (code) => {
    expect(OPERATING_CURRENCY_CODES).toContain(code);
  });

  it.each([
    // precious-metal units, bond units, SDR, unit-of-account, test codes, and funds
    'XAU', 'XAG', 'XPD', 'XPT', 'XBA', 'XDR', 'XSU', 'XTS', 'XXX', 'XUA', 'USN', 'CHE', 'CLF',
  ])('excludes %s, which is not a currency a business bills in', (code) => {
    expect(OPERATING_CURRENCY_CODES).not.toContain(code);
  });

  it('is sorted, unique, and upper-case three-letter codes', () => {
    const sorted = [...OPERATING_CURRENCY_CODES].sort();
    expect(OPERATING_CURRENCY_CODES).toEqual(sorted);
    expect(new Set(OPERATING_CURRENCY_CODES).size).toBe(OPERATING_CURRENCY_CODES.length);
    for (const c of OPERATING_CURRENCY_CODES) expect(c).toMatch(/^[A-Z]{3}$/);
  });
});
