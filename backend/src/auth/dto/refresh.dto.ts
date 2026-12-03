import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

/**
 * Body for the token-rotation endpoints.
 *
 * WHY `refreshToken` IS OPTIONAL
 * ------------------------------
 * It used to be required, and that was correct while the body was the only place
 * a refresh token could come from. With cookies it is not: in cookie mode the
 * token arrives in an HttpOnly cookie and there is deliberately nothing in the
 * body — so a required field rejected every rotation with
 * `400 refreshToken must be a string`, and the session died at the first
 * refresh instead of continuing for its full lifetime.
 *
 * That failure is invisible to a unit test that stubs the HTTP layer, because
 * validation runs in a pipe the stub never reaches. It is caught by the e2e spec
 * next to this file, which boots a real Nest application.
 *
 * The rule is enforced where it belongs: `refresh` still rejects a request with
 * no token in either place, with a 401 rather than a 400, because "you are not
 * authenticated" is a more accurate answer than "your body is malformed" when the
 * credential simply is not there.
 */
export class RefreshDto {
  @ApiPropertyOptional({
    description:
      'Refresh token. Optional: in cookie mode the token is sent as an HttpOnly cookie instead.',
  })
  @IsOptional()
  @IsString()
  refreshToken?: string;
}
