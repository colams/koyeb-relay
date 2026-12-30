# relay — Koyeb 端 WebSocket 原始 TCP 中继（NestJS）

Koyeb Web Service 端：在 443 上接受 WebSocket `/tunnel`，经 `X-Relay-Colams`（以及可选的 Bearer Token）鉴权、目标域名/端口校验和私网检查后，把 WebSocket 二进制帧还原成到目标服务器的原始 TCP 字节流。它不解密 TLS。

- 文档索引：[docs/README.md](docs/README.md)
- 在线文档/契约入口与使用示例：[docs/中继使用文档.md](docs/中继使用文档.md)
- 客户端配置与项目特有支持：[docs/客户端配置与特有支持.md](docs/客户端配置与特有支持.md)
- 统一多路复用协议契约：[docs/统一多路复用隧道协议.md](docs/统一多路复用隧道协议.md)、[protocol.json](protocol.json)；三端共用安全测试向量 [security-vectors.json](security-vectors.json)，跨仓库一致性校验 `npm run contract:check`（需同级 `../cloudflare-relay`、`../relay-desktop`）
- 通用出网探针（可选诊断路由）：[docs/egress-region-placement.md](docs/egress-region-placement.md)

## 技术栈与目录

- Node.js >= 22，NestJS 12（`@nestjs/common` / `@nestjs/core` / `@nestjs/platform-express`），TypeScript
- `ws`：在 Nest 的 HTTP server 的 `upgrade` 事件上处理 WebSocket 隧道
- `@nestjs/swagger` 生成 OpenAPI 3.0 与 Swagger UI；`nestjs-knife4j-plus` 提供 Knife4j UI
- Vitest；`npm run build` 通过 Nest CLI 输出 `dist/main.js`

~~~text
仓库根
  src/main.ts                        读配置 → 创建 Nest → colams 门禁 → 区域路由 → 文档 → 监听 0.0.0.0:$PORT
  src/app.module.ts                  DynamicModule：controllers + RELAY_CONFIG + RelayService
  src/config.ts                      环境变量解析、LIMITS 与生产安全基线
  src/controllers/
    health.controller.ts             GET /healthz
    tunnel.controller.ts             /tunnel 普通 HTTP → 426，并在 OpenAPI 中文档化
    debug.controller.ts              可选 /debug/egress 通用出网探针（默认关闭）
    metrics.controller.ts            GET /metrics（Prometheus 文本，受 colams 门禁）
    docs.ts                          DocumentBuilder + SwaggerModule + knife4jSetup
  src/tunnel/
    relay.service.ts                 生命周期与 http.Server 'upgrade' 挂载
    tunnel-hub.ts                    升级鉴权、域名/端口校验、SSRF、统一多路复用隧道状态机
    frames.ts                        二进制数据帧编解码（4 字节大端 streamId + payload）
  src/gateway/
    region-router.ts                 ?region= 转发 HTTP 与 WebSocket Upgrade
    egress-proxy.ts                  会话粘性上游出口代理（HTTP CONNECT）
    connection-limits.ts             每 IP 并发/建连速率限制与 X-Forwarded-For 解析
  src/security/
    colams-gate.ts                   X-Relay-Colams 全局门禁
    host-policy.ts                   主机名规范化与后缀白名单
    ip.ts                            公网 IP 判断（IPv4 + IPv6 + IPv4-mapped）
  src/infra/
    logger.ts                        一行一条 JSON 日志
    metrics.ts                       Prometheus 文本指标注册表
  test/*.spec.ts                     Vitest：12 个文件、97 项测试
  docs/                              使用、协议、优化、客户端配置与历史文档
  Dockerfile                         多阶段构建
~~~

## 本地运行

~~~bash
npm ci
npm run build
RELAY_COLAMS='local-colams' PORT=8000 npm run start:prod

# 另开终端
curl -sS http://127.0.0.1:8000/healthz                         # {"ok":true}
curl -sS http://127.0.0.1:8000/api-json | jq '.info.title'
# 本地文档：http://127.0.0.1:8000/api、/doc.html、/api-json、/api-yaml
~~~

开发时可用 `npm run start:dev`。只有 `RELAY_COLAMS` 是建议设置的；不设 `RELAY_TOKEN` 时只靠 `X-Relay-Colams` 门禁。

~~~bash
npm test               # 97 项，12 个文件，不需要外网
npm run typecheck      # tsc --noEmit（src + test）
npm run build && npm run bench   # 可选：本地离线吞吐压测（scripts/load-bench.mjs）
npm run contract:check # 可选：校验三仓库 protocol.json / security-vectors.json 逐字节一致
~~~

测试注入假 DNS、本地 echo TCP server、本地 CONNECT 代理和本地 WebSocket，不发出外网连接。覆盖：token/401、域名白名单与默认全放行、端口白名单、全部 DNS 结果的私网检查、带 URL 分隔符的 host、统一协议多流隔离与流级/连接级错误、重复 id/流上限/opened 前数据、`X-Relay-Colams` 门禁与文档豁免、超时、最大并发、32 KiB 分帧、超大消息 1009、心跳、背压（只结束单流）、握手超时与合法 open 后解除、每 IP 并发/速率限制、会话粘性出口代理、区域网关 HTTP/Upgrade 转发、Prometheus 指标、`protocol.json` 契约全量校验（帧格式/限制常量/错误码/豁免路径）、三端共用 `security-vectors.json` 安全向量校验、全局/每 IP 活动流配额、限流窗口过期清理与硬上限、指标标签缓存、`/debug/egress` 探针配置与行为，以及 Nest HTTP、Swagger UI、`/api-json`、Knife4j 的 e2e。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `PORT` | 否 | `8000` | Koyeb 注入的端口。进程固定监听 `0.0.0.0:$PORT`。 |
| `RELAY_COLAMS` | 否（生产必填） | `colams`（生产不可用默认值） | 除豁免路径外的所有 HTTP 请求与 WebSocket Upgrade 必须带 `X-Relay-Colams: <值>`，否则 403。空白值启动失败；`NODE_ENV=production` 时使用默认值会直接启动失败，请用 Koyeb Secret 设成随机值。 |
| `RELAY_TOKEN` | 否 | 未设置 | 可选。非空且不含空白即可（没有最小长度）。设置后 `/tunnel` 升级还必须带 `Authorization: Bearer <RELAY_TOKEN>`；不设置则跳过 Bearer 校验，只有 colams 门禁。 |
| `RELAY_ALLOWED_HOSTS` | 否 | 允许所有合法域名 | 逗号分隔的域名**后缀**；`qq.com` 同时匹配 `qq.com` 与 `*.qq.com`；也接受 `.qq.com` / `*.qq.com`。不接受 IP 字面量。**不设置（或设为 `*` / 空值）时允许所有合法域名**；设置具体清单时只允许清单内的域名及其子域。 |
| `RELAY_ALLOWED_PORTS` | 否 | `443,80` | 逗号分隔的目标端口（1–65535 的整数）。 |
| `RELAY_MAX_CONNS` | 否 | `64` | 全局同时活动的 WebSocket 隧道上限；超限的新升级返回 HTTP 503（带 `Retry-After: 5`）。适配 Koyeb 低配实例的保守默认值，可按实测调整。 |
| `RELAY_MAX_CONNS_PER_IP` | 否 | `32` | 每个客户端 IP 的最大活动 WebSocket 连接数；超限升级返回 429 `{"error":"max_connections_per_ip"}`；`0` 关闭。 |
| `RELAY_MAX_STREAMS` | 否 | `256` | 全局最大活动流数（`opening` + `open`，跨所有 WebSocket）；超限的新 `open` 返回流级 `error(id, STREAM_LIMIT)`（连接保留）；`0` 关闭。 |
| `RELAY_MAX_STREAMS_PER_IP` | 否 | `128` | 每个客户端 IP 的最大活动流数（跨该 IP 的所有连接）；超限的新 `open` 返回流级 `error(id, STREAM_LIMIT)`；`0` 关闭。 |
| `RELAY_CONNECT_RATE_PER_MINUTE` | 否 | `120` | 每个客户端 IP 每分钟最大升级尝试数；超限返回 429 `{"error":"rate_limited"}`；`0` 关闭。 |
| `RELAY_TRUST_PROXY_HOPS` | 否 | `1` | 从 `X-Forwarded-For` 右侧数第几项作为客户端 IP（只信任边缘代理追加部分）；直连部署（无前置代理）请设 `0`。 |
| `RELAY_EGRESS_PROXIES` | 否 | 未设置 | 可选上游出口代理，逗号分隔 `http://[user:pass@]host:port`。配置后目标连接经 HTTP CONNECT 走代理；同一 `sessionId`（`X-Relay-Session` 或 `open` 帧的可选 `sessionId` 扩展）固定同一代理，实现会话粘性出口。 |
| `RELAY_EGRESS_PROXY_HOSTS` | 否 | 全部目标 | 仅这些域名后缀走出口代理；不设置或 `*` 时配置了代理即所有目标都走。 |
| `RELAY_REGIONS` | 否 | 未设置 | JSON 对象 `{"us":"https://relay-us.example.com", ...}`；配置后网关按 `?region=<id>` 把 HTTP 与 Upgrade 转发给对应区域 relay。 |
| `RELAY_REGION_PARAM` | 否 | `region` | 区域路由查询参数名。 |
| `LOG_LEVEL` | 否 | `info` | `debug` / `info` / `warn` / `error` / `silent`。 |
| `RELAY_DOCS_ENABLED` | 否 | 非生产 `true`；生产 `false` | 是否挂载 Swagger UI、`/api-json` 与 Knife4j；`false` 时这些路径 404。生产需要在线文档时显式设为 `true`。 |
| `RELAY_DEBUG_ENABLED` | 否 | `false` | 是否挂载 `/debug/egress` 通用出网探针诊断路由；仍需 `X-Relay-Colams` 门禁。设为 `true` 但未配置 `RELAY_EGRESS_CHECK_URL` 时路由仍不挂载（404）。 |
| `RELAY_EGRESS_CHECK_URL` | 否 | 未设置 | 仅调试：`/debug/egress` 向上游请求的探针地址，必须是 `http:` 或 `https:`；不内置任何第三方地址。 |
| `RELAY_EGRESS_CHECK_METHOD` | 否 | `GET` | 仅调试：探针请求方法，只允许 `GET` / `POST`。 |

**最小配置**：只设 `RELAY_COLAMS=<随机值>` 即可启动；请求带 `X-Relay-Colams: <同样的值>`。默认 `colams` 很弱，只适合当过滤误扫的门槛。

**生产安全基线（`NODE_ENV=production`，Dockerfile 已设置）**：`RELAY_COLAMS` 必须是非默认随机值，否则启动失败；`RELAY_DOCS_ENABLED` 未显式设置时默认关闭；未设 `RELAY_TOKEN`、未设 `RELAY_ALLOWED_HOSTS`、非生产环境使用默认 `colams`、生产开启文档等情况会在启动日志记录 warning（不打印具体值）。

> 客户端注意：桌面端独立仓库中只要 wsUrl 非空就认为 relay 已配置。`RELAY_TOKEN` 只有 relay 侧设置时才需要同步填到桌面界面；留空时请求不带 `Authorization`。桌面端只从环境变量读 `RELAY_COLAMS`（无界面字段），必须与 relay 一致。

域名参考清单（需要收紧时复制到 `RELAY_ALLOWED_HOSTS` 使用；**不设置该变量时默认允许所有合法域名，本清单不自动生效**）：

~~~text
qq.com,gtimg.com,gtimg.cn,qlogo.cn,weixin.qq.com,weixin.com,wechat.com,qpic.cn,tencent.com,tencent-cloud.net,tencent-cloud.com,tencentcs.com,tencentcloudapi.com,myqcloud.com,qcloud.com,tencentmusic.com,tencentvideo.com,workbuddy.cn,workbuddy.ai,codebuddy.cn,codebuddy.ai
~~~

启动时任何非法配置会打印具体错误并退出（错误信息不打印环境变量的值）。默认 `colams`、未设置 `RELAY_TOKEN` 等情况会记录 `weak_colams` / `auth_disabled` 警告（不记录具体值）。日志里出现 `HOST_NOT_ALLOWED` 时，日志中的 `host` 可以用来按实际流量补 `RELAY_ALLOWED_HOSTS` 清单。

## HTTP 路由与文档入口

| 请求 | 行为 |
| --- | --- |
| `GET /healthz` | `200 {"ok":true}`；无需 `X-Relay-Colams`。 |
| 除 `/healthz` 与文档入口外的 HTTP（含未知路径和 Upgrade） | 先过 `X-Relay-Colams`；缺失/错误 → `403 {"error":"colams_required"}`。 |
| `GET /tunnel` 且带 WebSocket Upgrade | 先过 colams；设置了 `RELAY_TOKEN` 时再校验 `Authorization: Bearer <token>`（失败 401，带 `WWW-Authenticate: Bearer`）；超过 `RELAY_MAX_CONNS` 返回 503。通过后由 TunnelHub 接管。 |
| `/tunnel` 的普通 HTTP 请求 | `426 {"error":"upgrade_required"}`，响应带 `Upgrade: websocket`。 |
| `GET /api` | Swagger UI（文档开启时，`@nestjs/swagger`）。 |
| `GET /api-json`、`GET /api-yaml` | OpenAPI 3.0 JSON / YAML（文档开启时）。 |
| `GET /doc.html` | Knife4j UI（文档开启时）。 |
| `GET /services.json` | Knife4j 的服务配置（文档开启时）。 |
| `GET /metrics` | Prometheus 文本格式指标（含活动隧道数、拒绝原因、错误码、字节数、DNS/连接尝试、背压、出口代理等）；**不豁免** `X-Relay-Colams`，不列入 OpenAPI。 |
| `/debug/egress`（任意方法） | 仅当 `RELAY_DEBUG_ENABLED=true` 且配置了 `RELAY_EGRESS_CHECK_URL` 时存在（否则 404）；**不豁免** `X-Relay-Colams`（缺失/错误 403）。按配置的方法请求探针并原样返回上游状态码、`content-type` 与正文（附 `cache-control: no-store`）；上游失败/超时 10s 返回 `502 {"error":"debug_egress_failed"}`。详见 [docs/egress-region-placement.md](docs/egress-region-placement.md)。 |

`X-Relay-Colams` **豁免**的路径：`/healthz`、`/api`、`/api/*`、`/api-json`、`/api-yaml`、`/doc.html`、`/services.json`、`/favicon.ico`、`/robots.txt`、`/assets/*`。文档入口及静态资源不需要 `X-Relay-Colams`。

- 只有一份由 controller/DTO 装饰器生成的 OpenAPI 文档；Knife4j 读取同一份 `/api-json`。`RELAY_DOCS_ENABLED=false` 时这些路径不再挂载（404）。
- OpenAPI 里声明了 `relay-token` HTTP Bearer securityScheme；`X-Relay-Colams` 没有作为 securityScheme 建模。Swagger UI 的 **Authorize** 只能设 Bearer，不会自动带 `X-Relay-Colams`。
- **Swagger / Knife4j 的 Try it out 不能做 WebSocket Upgrade**：普通 HTTP 打到 `/tunnel` 时，带对 colams 才会得到 426。不带 colams 的 Try it out 会先被门禁拦成 403。真正调用请用「隧道协议」或 [docs/中继使用文档.md](docs/中继使用文档.md) 里的 Node `ws` 示例。
- `/tunnel` 的实际 HTTP 路由由 `@All()` 处理（所有普通 HTTP 方法都返回 426）；OpenAPI 文档只保留一个 `GET` operation，避免 7 个重复 method 的噪音。`/debug/egress` 不列入 OpenAPI。

**区域路由（可选）**：配置 `RELAY_REGIONS` 后，任何带 `?<RELAY_REGION_PARAM>=<id>` 的 HTTP 请求或 WebSocket Upgrade 在通过 `X-Relay-Colams` 门禁后转发给对应区域 relay；不带/空参数在当前实例本机处理；未知 region → 400 `{"error":"unknown_region",...}`；转发失败/超时 → 502 `{"error":"region_forward_failed",...}`。转发时会剔除区域查询参数，保留其他查询参数与鉴权头。

## 隧道协议（统一多路复用）

一条 WebSocket 可以同时承载多条互相独立的目标 TCP 流，每条流用客户端分配的 32 位 `streamId` 标识。协议不再区分 v1 / v2；旧 `connect` / `connected` 单流协议已废除，不提供兼容入口。机器可读契约见 [protocol.json](protocol.json)，完整规范见 [docs/统一多路复用隧道协议.md](docs/统一多路复用隧道协议.md)。

~~~text
1. 带 X-Relay-Colams: <值>（设置了 RELAY_TOKEN 时再带 Authorization: Bearer <值>）完成 WebSocket Upgrade
2. client 发文本控制帧：{"type":"open","id":1,"host":"www.qq.com","port":443}（可选 `sessionId`，或升级头 `X-Relay-Session`，用于出口代理会话粘性，Koyeb 扩展）
3. relay 校验 host（合法域名；设置 RELAY_ALLOWED_HOSTS 清单时还要命中后缀）与 port 白名单 → DNS → 私网检查 → 直连已校验的 IP（配置了出口代理且目标命中时改经 HTTP CONNECT 代理连接该 IP）
4. relay 发文本控制帧：{"type":"opened","id":1}
5. 之后该流用二进制数据帧 [4 字节大端 streamId][payload] 双向传送原始 TCP 字节（payload ≤ 32 KiB）
6. 结束某条流：client 发 {"type":"fin","id":1}；目标 EOF 时 relay 发 {"type":"fin","id":1}
~~~

- 同一连接最多 64 条活动流（`opening` + `open`）；重复 `id` 返回流级 `error(id, STREAM_EXISTS)`，超过连接/全局/每 IP 流上限返回流级 `error(id, STREAM_LIMIT)`（连接不关闭）。
- 流级错误帧：`{"type":"error","id":1,"code":"HOST_NOT_ALLOWED","message":"..."}`，只结束该流，连接与其它流继续可用。
- 连接级错误帧不带 `id`（`INVALID_JSON` / `INVALID_MESSAGE` / `HANDSHAKE_TIMEOUT` / `INTERNAL_ERROR`），随后按映射关闭 WebSocket（1002 / 1002 / 1008 / 1011）。
- Upgrade 后 10s 内必须收到第一条通过校验（host/port 合法并开始建连）的 `open`，否则 `HANDSHAKE_TIMEOUT / 1008`；收到后连接可空闲等待新的 `open`。
- `open` 的固定字段是 `id` / `host` / `port`（`sessionId` 为本仓库可选扩展）；未知控制消息类型、非法 JSON、非法 `id`（0 / 小数 / 字符串）、旧 `connect` 帧、不足 4 字节或 streamId=0 的二进制帧都是连接级错误。
- 对未知或已结束 `streamId` 的二进制 / `fin` 帧：忽略（在途迟到帧不升级为连接级错误）。
- Node 实现额外使用 WebSocket ping/pong 控制帧做传输层心跳（默认每 25s；一个周期内未收到 pong 就 terminate）。它不是应用层协议帧，客户端 `ws` 默认自动 pong，不要禁用；Workers 版没有该心跳。
- 正常关闭：1000（连接正常关闭）或 1001（服务端关停）。

### 错误码

流级错误（带 `id`，不关闭 WebSocket）：

| `code` | 含义 |
| --- | --- |
| `HOST_NOT_ALLOWED` | host 非法（IP 字面量 / 格式不合法），或设置了 `RELAY_ALLOWED_HOSTS` 清单且 host 不在其中 |
| `PORT_NOT_ALLOWED` | 端口不在 `RELAY_ALLOWED_PORTS` 内 |
| `DNS_FAILED` | DNS 失败、超时或无结果（结果超过上限时按 IPv4/IPv6 交替保留并截断，不会因此报错） |
| `PRIVATE_ADDRESS` | DNS 的任一解析结果不是公网地址（整条流拒绝） |
| `CONNECT_TIMEOUT` | 目标 TCP 连接在 15s 总预算内未成功（每条流独立预算） |
| `CONNECT_FAILED` | 目标 TCP 连接失败（非超时） |
| `NOT_CONNECTED` | 该流收到 `opened` 之前发了数据帧 |
| `TARGET_ERROR` | 建连后目标侧 socket 读写出错 |
| `BACKPRESSURE` | 连接内 client→target 待写队列超过 1 MiB；只结束触发的流 |
| `STREAM_EXISTS` | 同一连接上这个 `id` 仍在使用（重复 `open`） |
| `STREAM_LIMIT` | 活动流数达到单连接 64 条、全局 `RELAY_MAX_STREAMS` 或每 IP `RELAY_MAX_STREAMS_PER_IP` 上限 |
| `INTERNAL_ERROR` | 该流的未预期服务端错误 |

连接级错误（不带 `id`，随后关闭 WebSocket）：

| `code` | WS close code | 含义 |
| --- | --- | --- |
| `INVALID_JSON` | 1002 | 文本控制帧不是合法 JSON |
| `INVALID_MESSAGE` | 1002 | 未知 type、非对象控制帧、非法 id（0 / 小数 / 字符串）、旧 `connect` 帧、不足 4 字节或 streamId=0 的二进制帧等 |
| `HANDSHAKE_TIMEOUT` | 1008 | Upgrade 后 10s 内没有收到第一条通过校验的 `open` |
| `INTERNAL_ERROR` | 1011 | 连接级未预期错误 |

> 超过 maxPayload（文本控制帧 32 KiB；二进制帧 4 字节头 + 32 KiB payload = 32772 字节）的入站消息以 close code **1009** 关闭，不发送 error 帧。
> 流级失败不再关闭 WebSocket，也不再使用 1013 之类的 close code。
> HTTP Upgrade 拒绝：403（colams）、401（Bearer）、503（全局 `RELAY_MAX_CONNS`）、429（每 IP 并发或速率限制，带 `Retry-After: 60`）、400（未知 region，JSON `unknown_region`）；区域转发失败返回 502 `region_forward_failed`。

### 诊断日志（DNS / 连接）

日志是一行一条 JSON。`LOG_LEVEL=debug` 时还会输出每次解析与连接尝试；所有流事件都带 `conn` / `stream` / `host` / `port`，连接级事件带 `conn`，不会输出 token、`X-Relay-Colams` 或代理凭据。

| event | level | 字段 | 说明 |
| --- | --- | --- | --- |
| `dns_lookup_ok` | debug | `addresses:[{address,family}]`, `addressCount`, `durationMs` | DNS 解析成功，记录完整结果 |
| `dns_lookup_failed` | warn | `code`, `message`, `durationMs` | DNS 抛错 / 超时（如 `ENOTFOUND`、`ETIMEDOUT`） |
| `dns_lookup_empty` | warn | `durationMs` | 解析结果为空 |
| `dns_too_many_addresses` | warn | `addresses`, `addressCount`, `uniqueAddressCount`, `maxAddressesPerHost`, `selected` | 结果超过上限；已校验全部结果为公网，按 IPv4/IPv6 交替保留并截断到上限 |
| `private_address_rejected` | warn | `addresses`（完整解析结果）, `blocked`（被判非公网的项）, `addressCount`, `durationMs` | 触发 `PRIVATE_ADDRESS`；`addresses` 里就是 relay 实际拿到的 IP |
| `connect_attempt_failed` | debug | `address`, `attempt`, `attemptCount`, `timeoutMs`, `durationMs`, `code`, `message` | 单个地址连接失败 |
| `connect_attempts_exhausted` | warn | `attemptCount`, `addressCount`, `lastCode`, `lastMessage`, `durationMs` | 所有地址都试完，随后发 `CONNECT_TIMEOUT` / `CONNECT_FAILED` |
| `connect_ok` | info | `address`, `attempt`, `attemptCount`, `durationMs` | 连上目标，带实际选中的地址 |

> 排查 `PRIVATE_ADDRESS`：看 `private_address_rejected.addresses` 与 `blocked`，那是 relay 侧 DNS 实际返回的全部结果（含 family）。

### 资源限制与行为（`src/config.ts` 的 `LIMITS`）

| 项目 | 值 |
| --- | --- |
| Upgrade → 首条通过校验的 `open` 超时 | 10s（`handshakeTimeoutMs`）；之后可空闲等待新的 `open` |
| 每条流的 DNS + TCP 建连总预算 | 15s（多 IP 共享；IPv4 与 IPv6 双通道并行拨号 Happy Eyeballs，任一通道连通即用；每条通道首个地址 60% 预算、其余平分剩余） |
| 最大 WebSocket 消息（maxPayload） | 32772 字节 = 4 字节 streamId + 32 KiB payload；文本控制帧 ≤ 32 KiB |
| 单连接活动流上限 | 64（`maxStreamsPerConnection`） |
| 全局 / 每 IP 活动流上限 | `RELAY_MAX_STREAMS=256` / `RELAY_MAX_STREAMS_PER_IP=128`（0 关闭）；超限的新 `open` 只收到流级 `STREAM_LIMIT` |
| 下发 client 背压（Node 实现） | `ws.bufferedAmount >= 1 MiB` 时暂停对应目标 socket 的读取；降至 <= 256 KiB 时恢复；不暂停整个 WebSocket |
| client → 目标背压 | 连接内所有流的待写字节共享 1 MiB（`wsHighWaterBytes`）；`target.write()` 返回 false 时该流后续帧入队等 `drain` 冲刷；**不调用 `ws.pause()`**，确保 pong 与控制帧可读；超限只给触发的流发 `error(id, BACKPRESSURE)` 并结束该流 |
| 心跳（Node 实现） | 每 25s 发 WS ping；一个周期内没 pong 就 terminate（客户端 ws 默认自动 pong） |
| DNS 结果数上限 | 16 |
| 全局最大并发连接 | `RELAY_MAX_CONNS`（默认 64 条活动 WebSocket；每条可承载最多 64 条流，实际目标并发另受全局/每 IP 活动流配额约束） |
| 每 IP 并发 / 速率限制 | 默认 32 条活动 WebSocket 连接、120 次/分钟升级尝试（`0` 关闭）；从 `X-Forwarded-For` 右侧按 `RELAY_TRUST_PROXY_HOPS` 取客户端 IP |
| 自适应出口 | 可选 `RELAY_EGRESS_PROXIES`：HTTP CONNECT 上游代理，按 `sessionId` rendezvous hashing 保持会话粘性；`RELAY_EGRESS_PROXY_HOSTS` 可只让指定后缀走代理 |
| 区域网关 | 可选 `RELAY_REGIONS` + `RELAY_REGION_PARAM`（默认 `region`）：把命中 region 的 HTTP/Upgrade 转发到区域 relay |

SSRF 关键点：先对**所有** DNS 结果做 `isPublicAddress`；任一不通过就整条流拒绝；随后用已校验的 **IP**（不再 hostname）调用 `net.connect`，避免二次解析。host 规范化用 `domainToASCII`，并先拒绝 `/ : ? @` 等 URL 分隔字符与 IP 字面量。

## 部署到 Koyeb

Koyeb 会注入 `$PORT`；`src/main.ts` 监听 `0.0.0.0:$PORT`。`Dockerfile` 是多阶段构建：build 阶段 `npm ci && npm run build`，runtime 阶段仅生产依赖并以非 root 的 `node` 用户运行 `node dist/main.js`。

### GitHub 集成

| Koyeb 配置项 | 值 |
| --- | --- |
| Builder | **Dockerfile** |
| Work directory | `/`（默认即可；仓库根就是 relay 服务） |
| Dockerfile path | `Dockerfile`（相对 Work directory） |
| Port / protocol | `8000` / HTTP |
| Route | `/` → 8000 |
| Health check | HTTP GET `/healthz` |
| Environment | `RELAY_COLAMS=<随机值>`（另可设 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS` 供桌面端/收紧域名） |

仓库根自带 `Dockerfile` 与 `package.json`，Koyeb 选 Dockerfile builder 即可；不要选默认 Buildpack。

若误用默认 Buildpack，仓库根的 `.npmrc`（`include=dev`）会保证生产模式下安装 devDependencies，避免 `nest build` 报 `nest: command not found`；`package.json` 的 `start` 直接运行 `dist/main.js`。`Dockerfile` 的 runtime 阶段用 `npm ci --omit=dev --include=prod` 覆盖该配置，仍只装生产依赖。

环境变量的 **Name** 必须是 `RELAY_COLAMS`，不是 `x-relay-colams`。`x-relay-colams` 是 HTTP Header 名；Koyeb 会以 `must be a valid environment variable name` 拒绝含连字符的变量名。

### 用 Koyeb CLI 直接上传当前目录

~~~bash
brew install koyeb/tap/koyeb
koyeb login

# 建议随机：只生成一个 colams 门禁 secret
mkdir -p ~/.config/koyeb-proxy
umask 077
openssl rand -hex 24 > ~/.config/koyeb-proxy/relay-colams
koyeb secrets create relaycolams --value-from-stdin < ~/.config/koyeb-proxy/relay-colams

# 当前服务为 colams/relay；region 例如 was / fra
koyeb deploy . colams/relay \\
  --type web \\
  --archive-builder docker \\
  --regions was \\
  --ports 8000:http \\
  --routes /:8000 \\
  --checks 8000:http:/healthz \\
  --env 'RELAY_COLAMS={{secret.relaycolams}}' \\
  --wait
~~~

- CLI 上传的目录就是构建上下文，所以在仓库根执行 `koyeb deploy .`，不需要 Work directory 覆盖。
- 如要用桌面端：另建一个 `RELAY_TOKEN` secret（例如 `koyeb secrets create relaytoken ...`），并在 deploy 时加 `--env 'RELAY_TOKEN={{secret.relaytoken}}'`；桌面界面填同一个 token（relay 不设 `RELAY_TOKEN` 时桌面端可留空）。
- 免费/旧 Starter 只能选 FRA / WAS；付费区域先测延迟。
- `NODE_ENV=production`（Dockerfile 已设置）时 `RELAY_COLAMS` 必须是随机非默认值；文档默认关闭（需要时显式 `RELAY_DOCS_ENABLED=true`）；建议同时设置 `RELAY_TOKEN` 与 `RELAY_ALLOWED_HOSTS`。
- 不要把 token 直接塞命令行或 URL；用 Secret 引用；也不要在日志/回复里打印。

### 部署后验证

控制台 **Service → Overview / Domains** 显示的 **Service URL** 是 **https://colams.koyeb.app**。设 `BASE=https://colams.koyeb.app` 后：

~~~bash
curl -sS "$BASE/healthz"                                  # {"ok":true}
curl -sS "$BASE/api-json" | jq '.info, (.paths | keys)'   # 含 /healthz 与 /tunnel
# 本机若只有上游代理能出网：curl -x "$https_proxy" ...
~~~

- `/api`、`/api-json`、`/api-yaml`、`/doc.html`、`/services.json` 不带 Header 应可访问（文档开启时）。
- 不带 `X-Relay-Colams` 的 `/tunnel` / 未知路径 → 403；带对是 426（普通 HTTP）或进入 Upgrade。
- 遇到 `{"code":10,"message":"invalid request",...}` 不是 relay 的响应（它以 `{"error":"..."}` / `{"ok":true}` 为主）；核对是否用对了当前 Service URL/route，别用旧服务域名。`502 Service unavailable` 则说明实例未就绪/Health Check 未过，先看 Deployments 日志。

### Koyeb 优化配置（区域出口、上游出口代理、限流与指标）

以下几项都是可选的；只部署单实例时保持默认即可。

#### 1. 多区域出口（区域网关）

不同 Koyeb Region 部署同一镜像的区域 relay 节点，再在一个网关 relay 上配置 `RELAY_REGIONS`（值为各区域节点的 Koyeb Service URL）：

~~~bash
# 仅网关节点需要：区域 id → 区域 relay 基础 URL（http/https，不带路径/凭据）
RELAY_REGIONS='{"us":"https://<us-service>.koyeb.app","sg":"https://<sg-service>.koyeb.app"}'
RELAY_REGION_PARAM=region
~~~

- 每个区域节点与网关必须使用相同的 `RELAY_COLAMS`（以及按需相同的 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS` 等）；区域节点**不要**配置 `RELAY_REGIONS`。
- 客户端/探针把 region 放在连接 URL 上：`wss://<gateway>/tunnel?region=us`、`/healthz?region=us`、`/debug/egress?region=us`；不带 region 时由网关本机处理。
- 网关按 region 转发 HTTP 与 WebSocket Upgrade，剔除 region 查询参数并保留其他参数和鉴权头；未知 region 返回 400 `unknown_region`，转发失败返回 502 `region_forward_failed`。
- 区域出口由该区域 Koyeb 节点的实际网络出口决定，`placement` 仍是**不可用**的（Cloudflare Workers 专属）；按需在区域节点上设置 `RELAY_TRUST_PROXY_HOPS=2` 以正确解析经网关与 Koyeb 边缘追加后的客户端 IP。
- 详见 [docs/egress-region-placement.md](docs/egress-region-placement.md)。

#### 2. 会话粘性出口代理（固定/多出口上游）

当按出口 IP 校验的签名 URL 间歇失败时，可让部分或全部目标经部署方提供的 HTTP CONNECT 上游代理出网：

~~~bash
RELAY_EGRESS_PROXIES='http://proxy-a.example.com:3128,http://user:pass@proxy-b.example.com:3128'
# 只让命中后缀的目标走代理；不设或设为 * 时所有目标都走代理
RELAY_EGRESS_PROXY_HOSTS='signed.example.com,cdn.example.com'
~~~

- 客户端在升级头带稳定的 `X-Relay-Session: <1-128 个可打印非空格字符>`，或在 `open` 帧里带 `"sessionId"`（Koyeb 扩展）；同一 sessionId 通过 rendezvous hashing 固定到同一代理，代理列表不变时重连仍粘性。
- 未带 sessionId 时使用列表中的第一个代理；未配置代理时直连目标。代理 URL 只支持 `http://[user:pass@]host:port`，不会记录含凭据的 URL。
- 只支持标准 HTTP CONNECT；代理出口 IP 的稳定性由代理服务保证，relay 侧通过 [docs/relay-服务端优化方案.md](docs/relay-服务端优化方案.md) 说明取舍。

#### 3. 限流、生产安全与指标

- 默认 `RELAY_MAX_CONNS=64`、`RELAY_MAX_CONNS_PER_IP=32`、`RELAY_MAX_STREAMS=256`、`RELAY_MAX_STREAMS_PER_IP=128`、`RELAY_CONNECT_RATE_PER_MINUTE=120`；按 Koyeb 实例规格与压测结果调整，`0` 可关闭对应限制。
- 本地压测：`npm run build && npm run bench`（默认 4 连接 × 28 流 = 112 流，同进程本地 echo，约 45 MiB/s 双向聚合；同进程 RSS 增量包含压测客户端，不代表服务端独立内存）。
- `RELAY_TRUST_PROXY_HOPS` 默认 `1`（Koyeb 边缘代理场景；直连部署设为 `0`，避免伪造 `X-Forwarded-For`）。
- 生产环境必须设置随机 `RELAY_COLAMS`；建议同时设置 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS`，并保持 `RELAY_DOCS_ENABLED=false`。
- 指标：`curl -H "X-Relay-Colams: $RELAY_COLAMS" https://<gateway>/metrics` 返回 Prometheus 文本（活动连接、升级拒绝原因、错误码、字节、DNS/连接尝试、背压、出口代理尝试等）；`/metrics` 不豁免 colams 门禁。
- 客户端侧（桌面端仓库）的连接池复用与重连不在本仓库内；服务端已支持单连接多流（每连接最多 64 条）。平台 scale-to-zero 场景仍建议客户端重试，或按需使用常驻实例。

### 上线检查清单

- [ ] `GET /healthz` 返回 200 `{"ok":true}`。
- [ ] `NODE_ENV=production` 时未使用默认 `RELAY_COLAMS`（启动不报错）；`RELAY_DOCS_ENABLED` 显式设置符合预期。
- [ ] `/api`、`/api-json`、`/doc.html` 可达；或已设 `RELAY_DOCS_ENABLED=false` 确认 404。
- [ ] `/metrics` 不带 `X-Relay-Colams` 返回 403、带对返回 200 且包含 `relay_connections_active`。
- [ ] 未配置调试探针时 `/debug/egress` 返回 404；验收完成后保持 `RELAY_DEBUG_ENABLED=false`。
- [ ] 不带 `X-Relay-Colams` 的 `/tunnel` / 未知路径 403；`/healthz` 与文档入口不带 Header 仍 200。
- [ ] 设了 `RELAY_TOKEN` 时，无/错 Bearer 的升级 401；URL 查询串里的 token 不通过。
- [ ] 设置 `RELAY_ALLOWED_HOSTS` 清单时，清单外域名返回 `HOST_NOT_ALLOWED`；不设时任意合法域名（如 `www.qq.com:443`）都能连，IP 字面量仍返回 `HOST_NOT_ALLOWED`；`169.254.169.254`、`127.0.0.1` 等解析结果返回 `PRIVATE_ADDRESS`。
- [ ] 正确的 WS 客户端对 `www.qq.com:443` 发送 `{"type":"open","id":1,...}`，收到 `{"type":"opened","id":1}` 后二进制数据帧可回显；同一连接开第二条流互不串流；随后由桌面端 local-proxy 做完整 TLS 验收。
- [ ] 若配置了 `RELAY_REGIONS`：`/healthz?region=<id>` 到达对应区域节点、未知 region 返回 400；若配置了出口代理：同一 sessionId 多次连接走同一代理且目标可达。
- [ ] Koyeb 日志是 JSON 行，只有 host/port/result/code 等，不含 token、URL 路径、查询串、Cookie、请求体。
- [ ] 免费实例 1 小时 scale-to-zero 唤醒耗时已实测（平台侧保活未实现）；长连接场景优先使用常驻实例。

## 已知问题（审计）

审计发现的两个 relay 运行时缺陷已于 2026-12-26 修复（详见 [docs/relay-审计报告-2026-12-22.md](docs/relay-审计报告-2026-12-22.md)）：

- **F1（高，已修）**：`RelayService.beforeApplicationShutdown` 在 Nest `dispose()` 之前关闭全部隧道并发 1001，另有 2s close 握手兜底与 3s `closeAllConnections()` 强制定时器；实测 SIGTERM 后 7ms 退出且客户端收到 1001。
- **F2（中，已修）**：client → 目标背压改为队列化写入 + `drain` 冲刷，不再调用 `ws.pause()`，pong 与控制帧可读。统一多路复用协议下超限只结束触发流并发送流级 `error(id, BACKPRESSURE)`，不再关闭整条 WebSocket（旧的 close 1013 描述属于协议 v1 历史行为）。

复现与回归脚本见 [docs/relay-audit-repro/README.md](docs/relay-audit-repro/README.md)。
