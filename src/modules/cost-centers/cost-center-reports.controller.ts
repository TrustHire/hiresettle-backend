import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CompanyRole, UserRole } from '@prisma/client';
import { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CompanyRoles } from '../../common/decorators/company-roles.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CompanyRoleGuard } from '../../common/guards/company-role.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { CostCentersService } from './cost-centers.service';

@ApiTags('cost-centers')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, CompanyRoleGuard)
@Roles(UserRole.COMPANY)
@CompanyRoles(CompanyRole.OWNER, CompanyRole.BILLING)
@Controller('companies/:id/cost-centers')
export class CostCenterReportsController {
  constructor(private readonly costCentersService: CostCentersService) {}

  @Get('report')
  @ApiOperation({ summary: 'Cost center spending report (OWNER/BILLING)' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'groupBy', required: false, enum: ['month'] })
  @ApiQuery({ name: 'format', required: false, enum: ['csv'] })
  async report(
    @CurrentUser('id') requesterId: string,
    @Param('id') companyId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('groupBy') groupBy?: string,
    @Query('format') format?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const result = await this.costCentersService.getReport(requesterId, companyId, { from, to, groupBy, format });
    if ((result as any).format === 'csv') {
      res?.setHeader('Content-Type', 'text/csv');
      res?.setHeader('Content-Disposition', 'attachment; filename="cost-center-report.csv"');
      return (result as any).content;
    }
    return result;
  }
}
