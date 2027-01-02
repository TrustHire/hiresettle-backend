import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class AdminRiskReviewDto {
  @ApiProperty({ example: 'Reviewed and approved after manual check' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  note!: string;
}
