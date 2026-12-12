import { BadRequestException } from '@nestjs/common';
import { LogisticsOpsController } from './logistics-ops.controller';

// The failed-attempt report must name the attempt it saw and the driver it concerns. Without both,
// a retry of a lost response can act on the successor trip.
describe('LogisticsOpsController.recordFailedAttempt: binding fields are required', () => {
  const svc = { recordFailedAttempt: jest.fn(async () => ({ ok: true })) };
  const ctrl = new LogisticsOpsController(svc as any);
  const user = { companyId: 'co-1' };
  beforeEach(() => svc.recordFailedAttempt.mockClear());

  it('refuses a report that names no attempt count', () => {
    expect(() =>
      ctrl.recordFailedAttempt('wb-1', user, { reason: 'Nobody home', expectedDriverId: null } as any),
    ).toThrow(BadRequestException);
    expect(svc.recordFailedAttempt).not.toHaveBeenCalled();
  });

  it('refuses a report with a malformed attempt count', () => {
    expect(() =>
      ctrl.recordFailedAttempt('wb-1', user, { reason: 'x', expectedAttemptCount: -1, expectedDriverId: null } as any),
    ).toThrow(BadRequestException);
    expect(() =>
      ctrl.recordFailedAttempt('wb-1', user, { reason: 'x', expectedAttemptCount: 1.5, expectedDriverId: null } as any),
    ).toThrow(BadRequestException);
    expect(svc.recordFailedAttempt).not.toHaveBeenCalled();
  });

  it('refuses a report that names no driver (null, meaning no live trip, must be sent explicitly)', () => {
    expect(() =>
      ctrl.recordFailedAttempt('wb-1', user, { reason: 'x', expectedAttemptCount: 0 } as any),
    ).toThrow(BadRequestException);
    expect(() =>
      ctrl.recordFailedAttempt('wb-1', user, { reason: 'x', expectedAttemptCount: 0, expectedDriverId: 42 } as any),
    ).toThrow(BadRequestException);
    expect(svc.recordFailedAttempt).not.toHaveBeenCalled();
  });

  it('passes a complete report through, with null for a parcel with no live trip', () => {
    const body = { reason: 'Nobody home', expectedAttemptCount: 0, expectedDriverId: null };
    ctrl.recordFailedAttempt('wb-1', user, body);
    expect(svc.recordFailedAttempt).toHaveBeenCalledWith('wb-1', 'co-1', body);
  });
});
