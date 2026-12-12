import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException } from '@nestjs/common';
import {
  MAX_RETURN_DESCRIPTION,
  RETURN_REASONS,
  validateReturnRequest,
} from './return-request.validation';

const VALID = { reason: 'DAMAGED', customerPhone: '082 000 0000' };

function rejects(body: Record<string, unknown>, message: RegExp) {
  expect(() => validateReturnRequest(body)).toThrow(BadRequestException);
  expect(() => validateReturnRequest(body)).toThrow(message);
}

describe('validateReturnRequest', () => {
  it('keeps RETURN_REASONS identical to the Prisma ReturnReason enum', () => {
    const schema = readFileSync(join(__dirname, '../../prisma/schema.prisma'), 'utf8');
    const block = schema.match(/enum ReturnReason \{([^}]*)\}/);
    expect(block).not.toBeNull();
    const fromSchema = block![1]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^[A-Z_]+$/.test(l));
    expect([...RETURN_REASONS]).toEqual(fromSchema);
  });

  it('accepts a minimal valid request and trims the phone', () => {
    expect(validateReturnRequest({ ...VALID, customerPhone: '  082 000 0000  ' })).toEqual({
      reason: 'DAMAGED',
      customerPhone: '082 000 0000',
      customerEmail: undefined,
      description: undefined,
      preferredMethod: undefined,
    });
  });

  it('rejects an unknown or missing reason before it reaches the database', () => {
    rejects({ ...VALID, reason: 'DROP TABLE' }, /Choose a reason/);
    rejects({ ...VALID, reason: undefined }, /Choose a reason/);
    rejects({ ...VALID, reason: { $ne: null } }, /Choose a reason/);
    rejects({ ...VALID, reason: 'damaged' }, /Choose a reason/);
  });

  it('rejects a phone that is missing, too short, too long or not a phone', () => {
    rejects({ ...VALID, customerPhone: '' }, /valid phone/);
    rejects({ ...VALID, customerPhone: '12345' }, /valid phone/);
    rejects({ ...VALID, customerPhone: '1234567890123456' }, /valid phone/);
    rejects({ ...VALID, customerPhone: '<script>082000000</script>' }, /valid phone/);
    rejects({ ...VALID, customerPhone: 1234567890 }, /valid phone/);
  });

  it('rejects a malformed email and accepts an absent one', () => {
    rejects({ ...VALID, customerEmail: 'not-an-email' }, /valid email/);
    rejects({ ...VALID, customerEmail: 'a b@c.d' }, /valid email/);
    rejects({ ...VALID, customerEmail: ['a@b.co'] }, /valid email/);
    rejects({ ...VALID, customerEmail: `${'a'.repeat(250)}@b.co` }, /valid email/);
    expect(validateReturnRequest({ ...VALID, customerEmail: '' }).customerEmail).toBeUndefined();
    expect(validateReturnRequest({ ...VALID, customerEmail: ' Buyer@Example.com ' }).customerEmail).toBe(
      'Buyer@Example.com',
    );
  });

  it('bounds the description and treats blank text as absent', () => {
    rejects({ ...VALID, description: 'x'.repeat(MAX_RETURN_DESCRIPTION + 1) }, /at most 1000/);
    rejects({ ...VALID, description: { a: 1 } }, /must be text/);
    expect(validateReturnRequest({ ...VALID, description: '   ' }).description).toBeUndefined();
    expect(validateReturnRequest({ ...VALID, description: 'Cracked lid' }).description).toBe('Cracked lid');
  });

  it('accepts only PICKUP or DROPOFF as a preferred method', () => {
    rejects({ ...VALID, preferredMethod: 'COURIER' }, /pickup or drop-off/);
    expect(validateReturnRequest({ ...VALID, preferredMethod: 'DROPOFF' }).preferredMethod).toBe('DROPOFF');
  });

  it('treats a missing body as a missing reason rather than crashing', () => {
    rejects(undefined as unknown as Record<string, unknown>, /Choose a reason/);
  });
});
