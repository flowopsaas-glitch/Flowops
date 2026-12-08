import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { OwnerService } from './owner.service';

/**
 * Creating a tenant from the owner console writes a Company row. The write
 * must carry only the fields the draft DTO names. A caller that bypasses the
 * HTTP pipe must not be able to set the id, the active flag, the company id or
 * commercial fields by adding them to the body.
 *
 * These tests run without a database. They drive the real method with a stub
 * Prisma client and check the exact data that would be written.
 */

function harness(createImpl?: (args: any) => Promise<any>) {
  const create = jest.fn(createImpl ?? (async (args: any) => ({ id: 'cmp-new', ...args.data })));
  const svc = Object.create(OwnerService.prototype) as OwnerService;
  (svc as any).prisma = { company: { create } };
  return { svc, create };
}

/** The keys of `data` that would actually be written (undefined means "use the default"). */
function writtenKeys(data: Record<string, unknown>): string[] {
  return Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k]) => k)
    .sort();
}

describe('draftTenant', () => {
  it('writes only the named draft fields, and creates the tenant inactive', async () => {
    const { svc, create } = harness();
    await svc.draftTenant({
      name: 'Mokoena Freight',
      email: 'ops@mokoena.co.za',
      phone: '+27111234567',
      plan: 'professional',
      tradingName: 'Mokoena',
      address: '1 Main Road',
      city: 'Johannesburg',
      country: 'ZA',
      currency: 'ZAR',
      vatNumber: '4000000000',
    });
    const data = create.mock.calls[0][0].data;
    expect(writtenKeys(data)).toEqual(
      [
        'address', 'city', 'country', 'currency', 'email', 'isActive', 'name',
        'phone', 'plan', 'tradingName', 'vatNumber',
      ].sort(),
    );
    expect(data.isActive).toBe(false);
  });

  it('drops smuggled fields that are not part of the draft', async () => {
    const { svc, create } = harness();
    await svc.draftTenant({
      name: 'Mokoena Freight',
      id: 'attacker-chosen-id',
      companyId: 'another-tenant',
      isActive: true,
      commercialStatus: 'ACTIVE',
      trialEndsAt: new Date('2099-01-01'),
    } as any);
    const data = create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('id');
    expect(data).not.toHaveProperty('companyId');
    expect(data).not.toHaveProperty('commercialStatus');
    expect(data).not.toHaveProperty('trialEndsAt');
    expect(data.isActive).toBe(false);
  });

  it('leaves schema defaults in place when optional fields are absent', async () => {
    const { svc, create } = harness();
    await svc.draftTenant({ name: 'Only A Name' });
    expect(writtenKeys(create.mock.calls[0][0].data)).toEqual(['isActive', 'name']);
  });

  it('turns a duplicate email into a 409, not a 500', async () => {
    const { svc } = harness(async () => {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    });
    await expect(svc.draftTenant({ name: 'Dup', email: 'ops@mokoena.co.za' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('rethrows any other database error unchanged', async () => {
    const boom = new Error('connection reset');
    const { svc } = harness(async () => {
      throw boom;
    });
    await expect(svc.draftTenant({ name: 'x' })).rejects.toBe(boom);
  });
});
