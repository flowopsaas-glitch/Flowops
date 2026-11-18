const CURRENCY_KEY = 'flowops_currency';
const DRIVER_KEY = 'flowops.driver';

const SYMBOLS: Record<string, string> = {
  ZAR: 'R',
  USD: '$',
  GBP: '£',
  EUR: '€',
  ZIG: 'ZiG ',
  KES: 'KSh ',
  NGN: '₦',
  BWP: 'P',
  NAD: 'N$',
  ZMW: 'ZK ',
  MZN: 'MT ',
};

export function getDriverCurrency(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const rawDriver = localStorage.getItem(DRIVER_KEY);
      if (rawDriver) {
        const parsed = JSON.parse(rawDriver) as { currency?: string };
        if (parsed?.currency && parsed.currency.trim()) {
          return parsed.currency.trim().toUpperCase();
        }
      }
      const stored = localStorage.getItem(CURRENCY_KEY);
      if (stored && stored.trim()) return stored.trim().toUpperCase();
    }
  } catch {
    /* ignore storage errors */
  }
  const winCode =
    typeof window !== 'undefined'
      ? (window as unknown as { __FLOWOPS_CURRENCY__?: string }).__FLOWOPS_CURRENCY__
      : undefined;
  return winCode && winCode.trim() ? winCode.trim().toUpperCase() : 'ZAR';
}

export function setDriverCurrency(code?: string | null): void {
  const normalized = code && code.trim() ? code.trim().toUpperCase() : null;
  if (typeof window !== 'undefined') {
    const win = window as unknown as { __FLOWOPS_CURRENCY__?: string };
    if (normalized) win.__FLOWOPS_CURRENCY__ = normalized;
    else delete win.__FLOWOPS_CURRENCY__;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      if (normalized) localStorage.setItem(CURRENCY_KEY, normalized);
      else localStorage.removeItem(CURRENCY_KEY);
    }
  } catch {
    /* ignore storage errors */
  }
}

export function formatDriverMoney(
  amount: unknown,
  decimals = 2,
  currencyOverride?: string,
): string {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  const code = (currencyOverride || getDriverCurrency()).toUpperCase();
  const prefix = SYMBOLS[code] ?? `${code} `;
  return `${prefix}${safe.toFixed(decimals)}`;
}
