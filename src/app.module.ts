import { DynamicModule, Module } from '@nestjs/common';

import { RELAY_CONFIG } from './config.js';
import type { RelayConfig } from './config.js';
import { DebugController } from './controllers/debug.controller.js';
import { HealthController } from './controllers/health.controller.js';
import { MetricsController } from './controllers/metrics.controller.js';
import { RelayService } from './tunnel/relay.service.js';
import { TunnelController } from './controllers/tunnel.controller.js';

@Module({})
export class AppModule {
  /** 配置从 main.ts 的 loadConfig 传入，测试也能用同一入口覆盖配置。 */
  static forRoot(config: RelayConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        TunnelController,
        MetricsController,
        ...(config.debugEnabled && config.egressCheckUrl !== '' ? [DebugController] : []),
      ],
      providers: [{ provide: RELAY_CONFIG, useValue: config }, RelayService],
      exports: [RelayService],
    };
  }
}
