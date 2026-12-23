import { IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class CreateApplicationDto {
  @IsString()
  @MaxLength(2000)
  pitchMessage: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  proposedFee?: number;
}

/**
 * Applications may only be submitted to listings that are open and not expired.
 * The service layer must verify the target listing is open and that
 * `expiresAt` is in the future before accepting this DTO; otherwise it must
 * reject the request with HTTP 410 Gone.
 */
export const APPLICATION_LISTING_EXPIRED_STATUS = 410;