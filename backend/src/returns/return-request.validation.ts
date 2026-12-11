import { BadRequestException } from '@nestjs/common';

/**
 * Validation for the public return request (POST /returns-portal/initiate).
 *
 * That route is unauthenticated apart from the return token, and it writes a
 * row. Until now the body went straight into Prisma: an unknown `reason` was
 * cast with `as any` and failed inside the database, and the phone and email
 * were stored as sent. This module is the single gate for those fields.
 *
 * `RETURN_REASONS` mirrors the Prisma `ReturnReason` enum (schema.prisma). A
 * spec pins the two lists together, so adding a value to one without the other
 * fails the build.
 */
export const RETURN_REASONS = [
  'DAMAGED',
  'DEFECTIVE',
  'WRONG_ITEM',
  'NOT_AS_DESCRIBED',
  'MISSING_PARTS',
  'NO_LONGER_NEEDED',
  'FAILED_DELIVERY',
  'LATE_DELIVERY',
  'OTHER',
] as const;

export type ReturnReasonValue = (typeof RETURN_REASONS)[number];

export const PREFERRED_METHODS = ['PICKUP', 'DROPOFF'] as const;

export const MAX_RETURN_DESCRIPTION = 1000;
const MAX_EMAIL = 254;
// Digits with optional leading +, spaces, dashes and brackets. 7 to 15 digits (E.164 upper bound).
const PHONE_SHAPE = /^\+?[0-9 ()-]+$/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ReturnRequestInput {
  reason: ReturnReasonValue;
  customerPhone: string;
  customerEmail?: string;
  description?: string;
  preferredMethod?: (typeof PREFERRED_METHODS)[number];
}

function fail(message: string): never {
  throw new BadRequestException(message);
}

/** Returns the normalised input, or throws a 400 that names the field. */
export function validateReturnRequest(body: Record<string, unknown> | null | undefined): ReturnRequestInput {
  const raw = body ?? {};

  const reason = raw.reason;
  if (typeof reason !== 'string' || !(RETURN_REASONS as readonly string[]).includes(reason)) {
    fail('Choose a reason for the return.');
  }

  const phone = typeof raw.customerPhone === 'string' ? raw.customerPhone.trim() : '';
  const digits = phone.replace(/\D/g, '');
  if (!phone || !PHONE_SHAPE.test(phone) || digits.length < 7 || digits.length > 15) {
    fail('Enter a valid phone number so the company can reach you about the collection.');
  }

  let customerEmail: string | undefined;
  if (raw.customerEmail !== undefined && raw.customerEmail !== null && raw.customerEmail !== '') {
    if (typeof raw.customerEmail !== 'string') fail('Enter a valid email address.');
    const email = raw.customerEmail.trim();
    if (email.length > MAX_EMAIL || !EMAIL_SHAPE.test(email)) fail('Enter a valid email address.');
    customerEmail = email;
  }

  let description: string | undefined;
  if (raw.description !== undefined && raw.description !== null && raw.description !== '') {
    if (typeof raw.description !== 'string') fail('The description must be text.');
    const text = raw.description.trim();
    if (text.length > MAX_RETURN_DESCRIPTION) {
      fail(`The description can be at most ${MAX_RETURN_DESCRIPTION} characters.`);
    }
    description = text || undefined;
  }

  let preferredMethod: ReturnRequestInput['preferredMethod'];
  if (raw.preferredMethod !== undefined && raw.preferredMethod !== null) {
    if (!(PREFERRED_METHODS as readonly unknown[]).includes(raw.preferredMethod)) {
      fail('Choose pickup or drop-off.');
    }
    preferredMethod = raw.preferredMethod as ReturnRequestInput['preferredMethod'];
  }

  return {
    reason: reason as ReturnReasonValue,
    customerPhone: phone,
    customerEmail,
    description,
    preferredMethod,
  };
}
