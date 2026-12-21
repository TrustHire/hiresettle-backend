import { Module } from '@nestjs/common';
import { CostCentersController } from './cost-centers.controller';
import { CostCenterReportsController } from './cost-center-reports.controller';
import { CostCentersService } from './cost-centers.service';

@Module({
  controllers: [CostCentersController, CostCenterReportsController],
  providers: [CostCentersService],
  exports: [CostCentersService],
})
export class CostCentersModule {}
