import { describe, it, expect, beforeEach, vi } from 'vitest';
import { exportCsv, csvFilename } from './exportCsv';

describe('exportCsv', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('does nothing when rows is empty', () => {
    const createObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    exportCsv([], 'empty.csv');
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('neutralizes formula prefixes in strings, keeps finite negative numbers unquoted, and adds UTF-8 BOM', async () => {
    let capturedBlob: Blob | null = null;
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn((b: Blob) => {
        capturedBlob = b;
        return 'blob:mock';
      }),
      configurable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    exportCsv(
      [
        {
          customer: '=CMD|"/c calc"!A0',
          note: '+SUM(A1:A2)',
          email: '@attacker',
          tabbed: '\tevil',
          cr: '\revil',
          balance: -145.5,
          quoted: 'A, "quoted"\nline',
        },
      ],
      'invoices.csv',
    );

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(capturedBlob).not.toBeNull();
    const bytes = new Uint8Array(await capturedBlob!.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    expect(text.startsWith('\uFEFF')).toBe(true);
    expect(text).toContain("'=CMD");
    expect(text).toContain("'+SUM(A1:A2)");
    expect(text).toContain("'@attacker");
    expect(text).toContain("'\tevil");
    expect(text).toContain('"\'\revil"');
    expect(text).toContain(',-145.5,');
    expect(text).toContain('"A, ""quoted""\nline"');
  });

  it('formats date-stamped csvFilename', () => {
    expect(csvFilename('waybills')).toMatch(/^waybills-\d{4}-\d{2}-\d{2}\.csv$/);
  });
});
