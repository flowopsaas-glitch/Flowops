import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { DispatchController } from './dispatch.controller';

/**
 * The live-link route returns the link to staff and never sends a message. It used to accept
 * sendSms and sendWhatsApp and drop them, so a request for a text came back as sent: false
 * with no error. These tests pin the refusal.
 */
function build() {
  const liveTracking = { generateLink: jest.fn(async () => ({ url: 'https://x/track/t', token: 't', sent: false })) };
  const controller = new DispatchController({} as any, liveTracking as any, {} as any, {} as any);
  const user = { id: 'u1', email: 'a@b.c', companyId: 'co-a', role: 'DISPATCH' } as any;
  return { controller, liveTracking, user };
}

describe('DispatchController.generateLiveLink', () => {
  it('returns the link for a plain request, passing only the company and waybill', async () => {
    const { controller, liveTracking, user } = build();

    const out = await controller.generateLiveLink(user, 'wb-1', {});

    expect(out).toEqual({ url: 'https://x/track/t', token: 't', sent: false });
    expect(liveTracking.generateLink).toHaveBeenCalledWith('co-a', 'wb-1');
  });

  it.each([
    [{ sendSms: true }],
    [{ sendWhatsApp: true }],
    [{ sendSms: true, sendWhatsApp: true }],
  ])('refuses %o instead of accepting it and sending nothing', async (body) => {
    const { controller, liveTracking, user } = build();

    // Synchronous: the route is not async, and Nest maps a thrown HttpException either way.
    expect(() => controller.generateLiveLink(user, 'wb-1', body as any)).toThrow(BadRequestException);
    expect(liveTracking.generateLink).not.toHaveBeenCalled();
  });

  it('treats an explicit false as no request to send', async () => {
    const { controller, liveTracking, user } = build();

    await controller.generateLiveLink(user, 'wb-1', { sendSms: false, sendWhatsApp: false });

    expect(liveTracking.generateLink).toHaveBeenCalledWith('co-a', 'wb-1');
  });
});
