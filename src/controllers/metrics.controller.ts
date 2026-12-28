import { Controller, Get, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';

import { RelayService } from '../tunnel/relay.service.js';

/** Prometheus 文本格式指标；受全局 X-Relay-Colams 门禁保护，不列入 OpenAPI。 */
@ApiExcludeController()
@Controller('metrics')
export class MetricsController {
  constructor(private readonly relay: RelayService) {}

  @Get()
  metrics(@Res() res: Response): void {
    res.status(200);
    res.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.send(this.relay.metricsText);
  }
}
