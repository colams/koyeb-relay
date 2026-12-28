import { All, Controller, Inject, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';

import { RELAY_CONFIG } from '../config.js';
import type { RelayConfig } from '../config.js';

/** 探针请求的总超时：避免上游无响应时长期占用连接。 */
const EGRESS_CHECK_TIMEOUT_MS = 10_000;

/**
 * 可选诊断路由 /debug/egress（仅当 RELAY_DEBUG_ENABLED=true 且配置了
 * RELAY_EGRESS_CHECK_URL 时由 AppModule 挂载）。
 * 它只是向部署方指定的固定 URL 发起一次请求并原样返回结果，不内置任何地址；
 * 不豁免 X-Relay-Colams 门禁，也不记录探针 URL 或响应内容。
 */
@ApiExcludeController()
@Controller('debug')
export class DebugController {
  constructor(@Inject(RELAY_CONFIG) private readonly config: RelayConfig) {}

  @All('egress')
  async egress(@Res() res: Response): Promise<void> {
    try {
      const upstream = await fetch(this.config.egressCheckUrl, {
        method: this.config.egressCheckMethod,
        signal: AbortSignal.timeout(EGRESS_CHECK_TIMEOUT_MS),
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      res.status(upstream.status);
      res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.send(body);
    } catch {
      // 不返回内部异常详情，也不记录探针 URL / 凭据。
      res.status(502).json({ error: 'debug_egress_failed' });
    }
  }
}
