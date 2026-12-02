import { Module, OnModuleInit } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { resolveAccessTokenTtl } from './access-token-ttl';
import { JwtStrategy } from './strategies/jwt.strategy';
import { JwtOwnerStrategy } from './strategies/jwt-owner.strategy';
import { AccountLockoutService } from '../common/guards/account-lockout.service';

@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      useFactory: (config: ConfigService) => ({
        secret: config.get('JWT_SECRET'),
        // Module-level default only. Every access token is signed with an
        // explicit per-call `expiresIn` (see AuthService.accessTokenTtl), which
        // jsonwebtoken lets override this — verified, not assumed. It stays here
        // because a `jwt.sign` without an override would silently inherit it,
        // and '4h' is the OLD lifetime: a wrong default that still works is the
        // kind of thing nobody notices. Keep it in step with
        // DEFAULT_ACCESS_TOKEN_TTL in access-token-ttl.ts.
        signOptions: { expiresIn: resolveAccessTokenTtl(config.get<string>('JWT_EXPIRES_IN')) },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtStrategy, JwtOwnerStrategy, AccountLockoutService],
  exports: [AuthService, JwtModule, AccountLockoutService],
})
export class AuthModule implements OnModuleInit {
  constructor(private readonly authService: AuthService) {}

  /** Seed the initial owner account on first boot (idempotent). */
  async onModuleInit() {
    await this.authService.seedOwnerIfNeeded();
  }
}
