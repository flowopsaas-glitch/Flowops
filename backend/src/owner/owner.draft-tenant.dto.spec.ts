import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { DraftTenantDto } from './dto/owner.dto';
import { PLAN_IDS } from '../billing/plan-entitlements';

/**
 * The owner console's draft-tenant body is validated by the same ValidationPipe
 * settings as production (main.ts). These tests run the real pipe on the real
 * DTO, so a change to the validators is caught here, not in a customer's
 * onboarding.
 */

const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  forbidNonWhitelisted: false,
  transformOptions: { enableImplicitConversion: true },
});

const base = { name: 'Mokoena Freight' };
const run = (body: Record<string, unknown>) =>
  pipe.transform({ ...base, ...body }, { type: 'body', metatype: DraftTenantDto });

async function rejects(body: Record<string, unknown>, field: string) {
  await expect(run(body)).rejects.toBeInstanceOf(BadRequestException);
  try {
    await run(body);
  } catch (e: any) {
    const fields = (e.getResponse()?.message ?? []).map((m: string) => m.split(' ')[0]);
    expect(fields).toContain(field);
  }
}

describe('DraftTenantDto validation', () => {
  it('the plan list is exactly the billing plans (no drift from PLAN_ENTITLEMENTS)', () => {
    expect([...PLAN_IDS].sort()).toEqual(
      ['starter', 'professional', 'professional_10', 'professional_25', 'professional_50', 'enterprise'].sort(),
    );
  });

  describe('plan', () => {
    it.each([...PLAN_IDS])('accepts the billing plan %s', async (plan) => {
      const out: any = await run({ plan });
      expect(out.plan).toBe(plan);
    });

    it.each(['growth', 'scale', 'free', 'enterprise_plus', ''])(
      'rejects %j, which is not a billing plan (it would otherwise be billed as starter)',
      async (plan) => {
        await rejects({ plan }, 'plan');
      },
    );

    it('normalises case and surrounding spaces before checking', async () => {
      const out: any = await run({ plan: '  Professional_10 ' });
      expect(out.plan).toBe('professional_10');
    });
  });

  describe('country', () => {
    it('accepts an ISO 3166-1 alpha-2 code', async () => {
      const out: any = await run({ country: 'ZA' });
      expect(out.country).toBe('ZA');
    });

    it('upper-cases and trims a valid code', async () => {
      const out: any = await run({ country: ' ng ' });
      expect(out.country).toBe('NG');
    });

    it.each(['XX', 'ZZ', 'ZAF', 'Z', ''])('rejects %j', async (country) => {
      await rejects({ country }, 'country');
    });
  });

  describe('currency', () => {
    it('accepts an ISO 4217 code', async () => {
      const out: any = await run({ currency: 'ZAR' });
      expect(out.currency).toBe('ZAR');
    });

    it('upper-cases a valid code', async () => {
      const out: any = await run({ currency: 'ngn' });
      expect(out.currency).toBe('NGN');
    });

    it.each(['ABC', 'ZA', 'ZARR', ''])('rejects %j', async (currency) => {
      await rejects({ currency }, 'currency');
    });
  });

  it('still accepts a draft that sets only a name', async () => {
    const out: any = await run({});
    expect(out.name).toBe('Mokoena Freight');
    expect(out.plan).toBeUndefined();
  });
});
