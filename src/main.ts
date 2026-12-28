import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module.js';
import { installColamsGate } from './security/colams-gate.js';
import { loadConfig } from './config.js';
import { DEFAULT_COLAMS } from './config.js';
import type { RelayConfig } from './config.js';
import { setupDocumentation } from './controllers/docs.js';
import { createLogger } from './infra/logger.js';
import { installRegionRouting } from './gateway/region-router.js';

let config: RelayConfig;
try {
  config = loadConfig(process.env);
} catch (err) {
  // 配置错误只打印错误本身，不打印环境变量内容（可能含 token）。
  process.stderr.write(`relay 配置错误: ${(err as Error).message}\n`);
  process.exit(1);
}

const logger = createLogger(config.logLevel);

if (config.token === '') {
  logger.warn('auth_disabled', { reason: 'RELAY_TOKEN_not_set', gate: 'X-Relay-Colams' });
}
if (config.colams === DEFAULT_COLAMS) {
  // 只记录事件，不记录门禁值本身。
  logger.warn('weak_colams', { reason: 'RELAY_COLAMS_default' });
}
if (config.debugEnabled && config.egressCheckUrl === '') {
  logger.warn('debug_egress_unconfigured', { reason: 'RELAY_EGRESS_CHECK_URL_not_set' });
}
if (config.allowedHosts === null) {
  logger.warn('hosts_unrestricted', { reason: 'RELAY_ALLOWED_HOSTS_not_set' });
}
if (String(process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production' && config.docsEnabled) {
  logger.warn('docs_enabled_in_production');
}

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
  // useProcessExit: 完成 onApplicationShutdown（发 close 帧、清理连接）后以 0 退出，
  // 不再把 SIGTERM 重新抛回进程（默认行为会让退出码变成 143）。
  app.enableShutdownHooks([], { useProcessExit: true });

  // 必须挂在 setupDocumentation 之前；否则 Swagger/Knife4j 路由会绕过全局门禁。
  installColamsGate(app, config.colams);
  // 区域路由同样必须在 colams 门禁之后、Swagger/Nest 路由之前安装。
  installRegionRouting(app, config.regionRouting, logger);

  if (config.docsEnabled) {
    await setupDocumentation(app);
  }

  await app.listen(config.port, '0.0.0.0');
  logger.info('listening', { port: config.port, docsEnabled: config.docsEnabled });
}

try {
  await bootstrap();
} catch (err) {
  logger.error('startup_failed', {
    code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN',
    message: (err as Error).message,
  });
  process.exitCode = 1;
}
