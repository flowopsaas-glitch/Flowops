import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { RailTimetableOwnerController } from './rail-timetable-owner.controller';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { OWNER_ONLY_KEY } from '../common/decorators/owner-only.decorator';
import { OwnerAuthGuard } from '../common/guards/owner-auth.guard';

/**
 * Owner routes must be marked @OwnerOnly() and must NOT be @Public(). OwnerAuthGuard
 * refuses every request otherwise (fail closed), so a @Public() here made the owner
 * timetable import unusable while the guard looked configured. This pins the metadata
 * the guard reads, so it cannot drift back.
 */
describe('RailTimetableOwnerController metadata', () => {
  it('is owner-only, guarded by OwnerAuthGuard, and not public', () => {
    expect(Reflect.getMetadata(OWNER_ONLY_KEY, RailTimetableOwnerController)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, RailTimetableOwnerController)).toBeUndefined();
    const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, RailTimetableOwnerController) ?? [];
    expect(guards).toContain(OwnerAuthGuard);
  });

  it('the import handler is not marked public', () => {
    const handler = RailTimetableOwnerController.prototype.importSharedTimetable;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
  });
});
