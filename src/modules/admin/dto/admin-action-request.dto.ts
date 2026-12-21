import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AdminActionType } from '@prisma/client';
import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateAdminActionRequestDto {
  @ApiProperty({ enum: AdminActionType })
  @IsEnum(AdminActionType)
  actionType!: AdminActionType;

  @ApiProperty({ example: 'Milestone' })
  @IsString()
  @IsNotEmpty()
  targetType!: string;

  @ApiProperty({ example: 'uuid' })
  @IsString()
  @IsNotEmpty()
  targetId!: string;

  @ApiPropertyOptional({ example: '1000000000' })
  @IsOptional()
  @IsString()
  amount?: string;

  @ApiProperty({ example: 'High-value refund requires dual control' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason!: string;

  @ApiPropertyOptional()
  @IsOptional()
  payload?: any;
}

export class DecideAdminActionRequestDto {
  @ApiPropertyOptional({ example: 'Approved after review' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}
