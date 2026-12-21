import { ApiProperty } from "@nestjs/swagger";
import { IsEmail, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from "class-validator";

export class UpdateProfileDto {
  @ApiProperty({ example: "Ada Lovelace", required: false })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @ApiProperty({ example: "HireSettle Inc.", required: false })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  company?: string;

  @ApiProperty({ example: "UTC", required: false })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  timezone?: string;

  @ApiProperty({ example: "ada@example.com", required: false })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiProperty({ example: "GABC...XYZ", required: false })
  @IsOptional()
  @IsString()
  stellarAddress?: string;

  @ApiProperty({ example: 'es', required: false, description: 'BCP-47 locale tag used for localized email templates (falls back to English)' })
  @IsOptional()
  @Matches(/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/, {
    message: 'locale must be a BCP-47 tag such as "en" or "es"',
  })
  locale?: string;

  @ApiProperty({ example: 'USDC:ISSUER', required: false, description: 'Preferred payout asset (must be in ALLOWED_TOKENS). Recruiters only.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  preferredPayoutAsset?: string;

  @ApiProperty({ example: 100, required: false, description: 'Max slippage for path payments in basis points (0-10000).' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  maxPayoutSlippageBps?: number;
}
