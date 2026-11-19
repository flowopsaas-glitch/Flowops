import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateAfcftaComplianceDto,
  LogPowerOutageDto,
  VerifyAfcftaComplianceDto,
} from './afcfta-compliance.dto';

describe('AfCFTA Compliance DTO validation', () => {
  it('accepts valid cross-border AfCFTA compliance submission', async () => {
    const dto = plainToInstance(CreateAfcftaComplianceDto, {
      originCountry: 'ZA',
      destinationCountry: 'KE',
      hsCode: '870421',
      documentUrl: 'https://cdn.flowops.africa/afcfta/coo-01.pdf',
      valueAddedPct: 62.5,
      estimatedDutySaving: 48000,
    });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });

  it('rejects malformed HS codes and out-of-range valueAddedPct', async () => {
    const dto = plainToInstance(CreateAfcftaComplianceDto, {
      originCountry: 'ZA',
      destinationCountry: 'Z', // too short
      hsCode: 'ABC',
      documentUrl: 'https://cdn.flowops.africa/afcfta/coo-01.pdf',
      valueAddedPct: 140,
    });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects invalid verification decision or outage siteName', async () => {
    const verifyDto = plainToInstance(VerifyAfcftaComplianceDto, { decision: 'BYPASS' });
    const outageDto = plainToInstance(LogPowerOutageDto, { siteName: 'X', backupPowerMode: 'NUCLEAR' });
    expect((await validate(verifyDto)).length).toBeGreaterThanOrEqual(1);
    expect((await validate(outageDto)).length).toBeGreaterThanOrEqual(2);
  });
});
