import { Module } from '@nestjs/common';
import { RecruitersController } from './recruiters.controller';
import { RecruitersService } from './recruiters.service';
import { KycService } from './kyc.service';
import { RecruiterReviewsService } from './recruiter-reviews.service';
import { FavoritesService } from './favorites.service';
import { PortfolioService } from './portfolio.service';
import { PortfolioController, PublicPortfolioController } from './portfolio.controller';
import { RecruiterAlertsController } from './recruiter-alerts.controller';
import { RecruiterAlertsService } from './recruiter-alerts.service';
import { RecruiterAlertsScheduler } from './recruiter-alerts.scheduler';
import { S3Module } from '../../common/s3/s3.module';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailModule } from '../../common/email/email.module';

@Module({
  imports: [S3Module, PrismaModule, NotificationsModule, EmailModule],
  controllers: [RecruitersController, PortfolioController, PublicPortfolioController, RecruiterAlertsController],
  providers: [
    RecruitersService,
    KycService,
    RecruiterReviewsService,
    FavoritesService,
    PortfolioService,
    RecruiterAlertsService,
    RecruiterAlertsScheduler,
  ],
  exports: [
    RecruitersService,
    KycService,
    RecruiterReviewsService,
    FavoritesService,
    PortfolioService,
    RecruiterAlertsService,
  ],
})
export class RecruitersModule {}