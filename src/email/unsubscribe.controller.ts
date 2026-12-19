import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { UnsubscribeService } from './unsubscribe.service';

/**
 * Issue #490: Signed one-click List-Unsubscribe endpoint (RFC 8058).
 */
@Controller('email/unsubscribe')
export class UnsubscribeController {
  constructor(private readonly unsubscribeService: UnsubscribeService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async unsubscribePost(
    @Query('token') queryToken?: string,
    @Body('token') bodyToken?: string,
  ) {
    const token = queryToken || bodyToken || '';
    return this.unsubscribeService.unsubscribe(token);
  }

  @Get()
  async unsubscribeGet(@Query('token') token = '') {
    return this.unsubscribeService.unsubscribe(token);
  }
}
