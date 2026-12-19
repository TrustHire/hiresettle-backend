import { Module } from '@nestjs/common';
import { EmailService } from './email.service';
import { BounceService } from './bounce.service';
import { BounceController } from './bounce.controller';
import { UnsubscribeService } from './unsubscribe.service';
import { UnsubscribeController } from './unsubscribe.controller';
import { PrismaModule } from '../common/prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [BounceController, UnsubscribeController],
  providers: [BounceService, UnsubscribeService, EmailService],
  exports: [EmailService, BounceService, UnsubscribeService],
})
export class EmailModule {}
