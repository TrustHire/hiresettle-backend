import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PasswordPolicyService } from './password-policy.service';

describe('PasswordPolicyService', () => {
  const createService = (values: Record<string, unknown> = {}) => {
    const config = {
      get: jest.fn((key: string, defaultValue?: unknown) =>
        key in values ? values[key] : defaultValue,
      ),
    } as unknown as ConfigService;
    return new PasswordPolicyService(config);
  };

  it('returns default policy', () => {
    const service = createService();
    expect(service.getPolicy()).toEqual({
      minLength: 8,
      requireUppercase: true,
      requireLowercase: true,
      requireNumber: true,
      requireSpecial: false,
    });
  });

  it('accepts a compliant password', () => {
    const service = createService();
    expect(() => service.validate('StrongPass1')).not.toThrow();
    expect(service.getUnmetRequirements('StrongPass1')).toEqual([]);
  });

  it('rejects a password missing required character classes', () => {
    const service = createService();
    expect(() => service.validate('abc')).toThrow(BadRequestException);
    const unmet = service.getUnmetRequirements('abc');
    expect(unmet).toContain('Password must be at least 8 characters');
    expect(unmet).toContain('Password must contain at least one uppercase letter');
    expect(unmet).toContain('Password must contain at least one number');
  });

  it('enforces special character when configured as string true/1/yes', () => {
    const service = createService({
      PASSWORD_REQUIRE_SPECIAL: 'yes',
      PASSWORD_REQUIRE_NUMBER: false,
    });
    expect(service.getUnmetRequirements('ValidPass')).toContain(
      'Password must contain at least one special character',
    );
    expect(() => service.validate('ValidPass!')).not.toThrow();
  });
});
