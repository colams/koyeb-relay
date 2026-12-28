import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { knife4jSetup } from 'nestjs-knife4j-plus';

const SWAGGER_UI_PATH = 'api';
const OPENAPI_JSON_PATH = '/api-json';

const DESCRIPTION = [
  'Koyeb 端 WebSocket 原始 TCP 中继的 API 文档。',
  '',
  '### HTTP 接口',
  '- `GET /healthz`：健康检查，无需鉴权。',
  '- `GET /tunnel`：WebSocket 隧道入口；必须带 `Upgrade: websocket` 与 `X-Relay-Colams: <RELAY_COLAMS>`。设置了 `RELAY_TOKEN` 时还需 `Authorization: Bearer <RELAY_TOKEN>`。普通 HTTP 请求会返回 426。',
  '',
  '### 使用 WebSocket 统一多路复用隧道',
  '1. 建立 `wss://<网关域名>/tunnel`（Koyeb 控制台显示的 Service URL），Header 带 `X-Relay-Colams: <RELAY_COLAMS>`；设置了 `RELAY_TOKEN` 时再带 `Authorization: Bearer <RELAY_TOKEN>`。',
  '2. 发送文本控制帧 `{"type":"open","id":1,"host":"www.qq.com","port":443}`；同一连接可交错打开多条流（最多 64 条活动流）。',
  '3. 收到 `{"type":"opened","id":1}` 后，用二进制帧 `[4 字节大端 streamId][payload]` 双向发送原始 TCP 字节（单帧 payload ≤ 32 KiB）。',
  '4. 结束某条流发送 `{"type":"fin","id":1}`；流级失败收到带 `id` 的 `{"type":"error","code":"...","message":"..."}`，连接与服务端其他流不受影响。',
  '5. 不带 `id` 的 error 是连接级错误（如 INVALID_JSON / INVALID_MESSAGE / HANDSHAKE_TIMEOUT），随后连接关闭。',
  '',
  '> Swagger UI 的 Try it out 不能完成 WebSocket Upgrade；请用 Node `ws`、wscat 或 local-proxy。',
  '> 完整说明见仓库的 `docs/中继使用文档.md` 与 `README.md`。',
].join('\n');

/**
 * 安装 @nestjs/swagger 与 Knife4j 两套文档 UI：
 *   - Swagger UI: /api
 *   - OpenAPI JSON: /api-json
 *   - Knife4j: /doc.html
 * Knife4j 只是读取同一份 OpenAPI JSON 的增强 UI，不生成第二份文档。
 */
export async function setupDocumentation(app: INestApplication): Promise<void> {
  const config = new DocumentBuilder()
    .setTitle('Koyeb Proxy Relay API')
    .setDescription(DESCRIPTION)
    .setVersion('0.2.0')
    .addTag('health', '健康检查')
    .addTag('tunnel', 'WebSocket 隧道（原始 TCP）')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'RELAY_TOKEN',
        description: '可选：设置了 RELAY_TOKEN 时，必须通过 Authorization: Bearer 头发送，不能放在 URL。',
      },
      'relay-token',
    )
    .build();

  const document = SwaggerModule.createDocument(app, config);
  // /tunnel 的 HTTP 路由由 @All() 处理（所有普通 HTTP 方法都返回 426），
  // 但 OpenAPI 里只保留一个 GET operation，避免 7 个重复 method 的噪音。
  const tunnelPath = document.paths?.['/tunnel'] as Record<string, unknown> | undefined;
  if (tunnelPath) {
    for (const method of ['post', 'put', 'patch', 'delete', 'options', 'head', 'trace']) {
      delete tunnelPath[method];
    }
  }
  SwaggerModule.setup(SWAGGER_UI_PATH, app, document, {
    customSiteTitle: 'Koyeb Proxy Relay API Docs',
    swaggerOptions: { persistAuthorization: true },
  });

  await knife4jSetup(app, [
    { name: 'Koyeb Proxy Relay', url: OPENAPI_JSON_PATH },
  ]);
}
