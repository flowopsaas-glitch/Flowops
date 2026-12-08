import 'reflect-metadata';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { OwnerController } from './owner.controller';
import { OwnerService } from './owner.service';
import { AlertingService } from '../alerting/alerting.service';
import { CompetitiveIntelligenceService } from '../ai/competitive-intelligence.service';
import { AiDevOpsService } from '../ai/ai-devops.service';
import { IntegrationSentinelService } from '../ai/integration-sentinel.service';
import { ObservabilityService } from '../observability/observability.service';
import { OwnerAuthGuard } from '../common/guards/owner-auth.guard';
import { OWNER_ONLY_KEY } from '../common/decorators/owner-only.decorator';
import { DraftTenantDto } from './dto/owner.dto';

/**
 * Route-level test for POST /api/v1/owner/tenants/draft.
 *
 * It sends real HTTP requests through the controller, the production
 * ValidationPipe settings (main.ts), and the production global prefix. Only two
 * things are replaced:
 *
 *  - OwnerService and the other controller dependencies, so no database runs.
 *  - OwnerAuthGuard. The real guard needs a Passport strategy and a JWT. The
 *    stub only checks that a request is or is not owner-authenticated. The real
 *    guard is tested by the owner auth specs, and the @OwnerOnly metadata on the
 *    controller is asserted below.
 */

const OWNER_HEADER = 'x-test-owner';

class StubOwnerGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    // The real OwnerAuthGuard throws 401 (not a false return, which Nest maps to 403).
    if (req.headers[OWNER_HEADER] !== 'yes') throw new UnauthorizedException('Owner authentication required');
    return true;
  }
}

describe('POST /owner/tenants/draft (route)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const draftTenant = jest.fn(async (dto: DraftTenantDto) => ({ id: 'cmp-new', isActive: false, ...dto }));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OwnerController],
      providers: [
        { provide: OwnerService, useValue: { draftTenant } },
        { provide: AlertingService, useValue: {} },
        { provide: CompetitiveIntelligenceService, useValue: {} },
        { provide: AiDevOpsService, useValue: {} },
        { provide: IntegrationSentinelService, useValue: {} },
        { provide: ObservabilityService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    })
      .overrideGuard(OwnerAuthGuard)
      .useClass(StubOwnerGuard)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: false,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1/owner/tenants/draft`;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => draftTenant.mockClear());

  const post = (body: unknown, owner = true) =>
    fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(owner ? { [OWNER_HEADER]: 'yes' } : {}) },
      body: JSON.stringify(body),
    });

  it('is declared owner-only at the controller (the real guard requires this metadata)', () => {
    expect(Reflect.getMetadata(OWNER_ONLY_KEY, OwnerController)).toBe(true);
  });

  it('refuses a request without owner authentication and never reaches the service', async () => {
    const res = await post({ name: 'Mokoena Freight' }, false);
    expect(res.status).toBe(401);
    expect(draftTenant).not.toHaveBeenCalled();
  });

  it('creates a draft for a valid owner request and passes the normalised DTO to the service', async () => {
    const res = await post({
      name: 'Mokoena Freight',
      plan: 'professional',
      country: 'za',
      currency: 'zar',
    });
    expect(res.status).toBe(201);
    expect(draftTenant).toHaveBeenCalledTimes(1);
    const dto = draftTenant.mock.calls[0][0];
    expect(dto).toBeInstanceOf(DraftTenantDto);
    expect(dto.country).toBe('ZA');
    expect(dto.currency).toBe('ZAR');
    expect(dto.plan).toBe('professional');
  });

  it('rejects a plan that is not a billing plan, before the service runs', async () => {
    const res = await post({ name: 'Mokoena Freight', plan: 'growth' });
    expect(res.status).toBe(400);
    expect(draftTenant).not.toHaveBeenCalled();
    const body = await res.json();
    expect(JSON.stringify(body)).toMatch(/plan/);
  });

  it('rejects an unknown country code before the service runs', async () => {
    const res = await post({ name: 'Mokoena Freight', country: 'XX' });
    expect(res.status).toBe(400);
    expect(draftTenant).not.toHaveBeenCalled();
  });

  it('rejects an unknown currency code before the service runs', async () => {
    const res = await post({ name: 'Mokoena Freight', currency: 'ABC' });
    expect(res.status).toBe(400);
    expect(draftTenant).not.toHaveBeenCalled();
  });

  it('strips smuggled fields so the service never receives them', async () => {
    const res = await post({
      name: 'Mokoena Freight',
      id: 'attacker-chosen-id',
      isActive: true,
      portalSubdomain: 'evil',
      featureOverrides: { everything: true },
    });
    expect(res.status).toBe(201);
    const dto: any = draftTenant.mock.calls[0][0];
    expect(dto).not.toHaveProperty('id');
    expect(dto).not.toHaveProperty('isActive');
    expect(dto).not.toHaveProperty('portalSubdomain');
    expect(dto).not.toHaveProperty('featureOverrides');
  });
});
