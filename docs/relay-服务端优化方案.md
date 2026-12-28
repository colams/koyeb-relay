# Relay 服务端出口稳定性优化方案（服务端已落地）

> 更新：2026-12-28
> 状态：**本仓库服务端可落地的部分已实施**（通用出口探针、会话粘性出口代理、每 IP 限流、指标、区域网关、生产安全基线、统一多路复用协议迁移）。平台固定出口 IP（A1）与客户端的自动重连等仍需在对应基础设施或仓库完成。
> 适用范围：本仓库 Node.js relay 服务端；协议已迁移为统一多路复用协议（见 [统一多路复用隧道协议.md](统一多路复用隧道协议.md)）。

## 1. 问题与观测

客户端做了建连并发配额优化后，部分按出口 IP 校验的签名 URL 仍会间歇失败。根因是服务端出口 IP 轮换，客户端无法单独根治。

| 观测项 | 结果 | 说明 |
| --- | --- | --- |
| 连续多次经 relay 查询出口 IP | 出现多个不同 IP | 每条 WS / 出站连接可能落到不同出口 |
| 访问按出口 IP 校验的签名 URL | 曾间歇失败（如 403） | 签名与实际出口 IP 绑定，出口变化即校验失败 |
| 上游代理出口 IP | 多次查询结果一致 | 出口稳定，但受上游网络策略限制，可能无法访问全部目标 |
| 上游直连部分目标域名 | 连接重置 / 网关错误 | 无法简单绕过 relay 走上游 |

现在可以用 `/debug/egress` 在固定探针上复测实际出口（见 [egress-region-placement.md](egress-region-placement.md)）。观测样本量与探针细节建议归档到具体部署记录。

## 2. 方案 A：会话粘性出口代理（已落地可配置路径）

### 2.1 已实施

- 新增 `RELAY_EGRESS_PROXIES`（逗号分隔的 `http://[user:pass@]host:port` 上游 HTTP CONNECT 代理）与 `RELAY_EGRESS_PROXY_HOSTS`（可选域名后缀白名单：只让易失败的签名 URL 流量走代理，其余直连）。
- 新增可选会话标识 `sessionId`：升级请求头 `X-Relay-Session`，或 `open` 控制帧的可选 `sessionId` 字段（Koyeb 扩展，1–128 个可打印非空格字符），已写入 [protocol.json](../protocol.json) 与 [统一多路复用隧道协议.md](统一多路复用隧道协议.md)。
- 同一 `sessionId` 对代理列表做 rendezvous hashing，固定选到同一代理；代理列表不变时，重连 / 进程重启仍保持同一映射（无需共享存储）。未传 sessionId 时使用第一个代理。sessionId 属于连接级，连接上首次生效后固定。
- 出口代理连接直接向代理发 `CONNECT <已校验的 IP>:<port>`，保留 SSRF 已校验 IP 的约束；支持代理 Basic 认证，不把含凭据的代理 URL 写入日志或错误响应。

> **仍然不能把 `X-Relay-Colams` 当会话标识**：它是所有客户端共享的门禁密钥，不是每客户端 / 设备唯一的会话 ID；用它哈希会把同一 `colams` 下的所有设备绑到同一个代理，更换 `colams` 会让所有会话一起迁移。必须使用独立的稳定 sessionId（登录态 / 设备 ID 派生）。

### 2.2 未由代码自动完成的部分

- **A1 单静态出口**：依赖部署平台提供固定出口 IP；需要在 Koyeb 控制台确认能力并使用专用出口 / 上游代理。本仓库通过“配置一个代理列表或单一代理”即可走固定上游出口，但代理本身需部署方提供。
- **A3 粘性缓存**：当前采用无状态 rendezvous hashing，不依赖共享存储；只有代理列表频繁扩缩容或需要跨不同 sessionId 迁移时，才需要共享存储 / TTL。

### 2.3 验收

1. 连续通过 `/debug/egress` 查询出口，确认与所配代理 / 节点一致。
2. 同一客户端带相同 `sessionId` 多次连接，走同一代理（`relay_egress_proxy_connections_total{result="ok"}` 增加，代理侧记录到同一出口）。
3. 代理不可用 / 返回非 200 时，`relay_tunnel_errors_total{code="CONNECT_FAILED"}` 或 `CONNECT_TIMEOUT` 增加且客户端收到对应流级错误帧；不会静默直连。

## 3. 方案 B：握手阶段连接保活（已随统一协议迁移移除）

- 旧协议 v1 在 `awaiting_connect` 阶段按 `poolPingIntervalMs=5000ms` 发 WebSocket ping、`awaitingMaxLifetimeMs=300000ms` 绝对上限；这两项属于“单连接单目标、可预热池”的旧模型。
- 统一多路复用协议下已移除它们：只保留升级后 10s 内必须收到首条合法 `open` 的 `handshakeTimeoutMs=10000`；桌面端连接池按需建立共享连接，不再预热空置 WS。
- Node 服务端继续保留连接级的传输层心跳（`pingIntervalMs=25000`，WS ping/pong 控制帧，一个周期未 pong 就 terminate），用于识别半开连接；Workers 版没有该心跳。
- 相关常量已写入 [protocol.json](../protocol.json)，由 [test/protocol.spec.ts](../test/protocol.spec.ts) 与 [test/tunnel-hub.spec.ts](../test/tunnel-hub.spec.ts) 覆盖。

### 3.1 风险控制

- 空闲 WS 占用服务端 FD 与内存：已有全局 `RELAY_MAX_CONNS`（默认 64 条活动 WS）、每 IP 并发（默认 32 条）与每分钟建连速率限制（默认 120）兜底；每条 WS 最多承载 64 条流，容量规划需按流数评估。
- 平台或中间代理的空闲连接超时通常 60–100s；客户端空闲连接回收（桌面端默认 60s）与 Node 每 25s 的 WS ping/pong 心跳可识别并清理失效连接。
- 生产验收后建议观察 `relay_connections_active`、`relay_streams_active`、`relay_streams_total`、`relay_upgrade_rejections_total` 指标，按实测调整限制。

## 4. 长期演进（多路复用，已于 2026-12-28 完成）

- 本仓库 Node 版已从协议 v1（一条 WebSocket 对应一条目标 TCP）迁移到**统一多路复用协议**：一条 WS 最多承载 64 条流，帧格式为文本 `open` / `fin` / `opened` / `error` + 二进制 `[4 字节大端 streamId][payload]`，与桌面端、Cloudflare Workers 版一致。
- 迁移保留了 Koyeb 特有功能：SSRF/域名端口校验、区域网关转发、会话粘性出口代理、每 IP/全局连接限流、Prometheus 指标、优雅退出、传输层心跳。
- 旧协议 v1 已废除且不提供兼容入口：仍发送 `{"type":"connect"}` 的旧客户端会收到连接级 `INVALID_MESSAGE`（1002）并被关闭。发布时需服务端与统一协议客户端同步切换；旧的业务调用方需按 [统一多路复用隧道协议.md](统一多路复用隧道协议.md) 改造。
- 协议契约统一为根目录 [protocol.json](../protocol.json)，由测试校验实现常量；外部桌面端/Workers 仓库按同一协议文档对齐。

## 5. 其他已落地的 Koyeb 优化

- 每 IP 并发上限（`RELAY_MAX_CONNS_PER_IP`，默认 32，0 关闭）与每分钟建连速率限制（`RELAY_CONNECT_RATE_PER_MINUTE`，默认 120，0 关闭），超限返回 HTTP 429。注意限流计数对象是 WebSocket 连接，不是流。
- `RELAY_TRUST_PROXY_HOPS`（默认 1）安全解析 `X-Forwarded-For` 右侧客户端 IP；直连部署设 0。
- `GET /metrics` Prometheus 文本指标（受 `X-Relay-Colams` 保护）：活动连接、活动流、累计流、拒绝原因、错误码、字节数、DNS / 连接尝试、背压、出口代理尝试等。
- 区域网关（`RELAY_REGIONS` + `RELAY_REGION_PARAM`）：Koyeb 多 Region 部署区域 relay，网关按 `?region=<id>` 转发 HTTP / Upgrade；见 [egress-region-placement.md](egress-region-placement.md)。
- 生产安全基线：`NODE_ENV=production` 强制非默认 `RELAY_COLAMS`，未显式配置时默认关闭在线文档；默认 `RELAY_MAX_CONNS` 降至 64 以更贴合 Koyeb 低配实例。
- 默认关闭 `/debug/egress`；验收后请保持关闭。
- 迁移后新增全局 / 每 IP 活动流配额（`RELAY_MAX_STREAMS=256` / `RELAY_MAX_STREAMS_PER_IP=128`，`0` 关闭）；超过任一配额的新 `open` 返回流级 `STREAM_LIMIT`，已有流不受影响。
- `ConnectionLimiter` 的每分钟速率窗口改为按时间定期清理 + 50,000 条硬上限，避免大量不同 IP 时 Map 无界增长；`Metrics` 为零/单标签提供无分配快速路径并缓存标签组合，降低逐帧打点开销。
- 跨仓库契约：`protocol.json`（协议常量/错误码/客户端与服务端字段）与 `security-vectors.json`（host 规范化、白名单、公网/私网、桌面端直连判定）在 koyeb-relay / cloudflare-relay / relay-desktop 三仓库逐字节一致，各自测试读取本地副本校验实现；`npm run contract:check` 校验三仓库副本一致。
- 本地压测（2026-12-28，`npm run build && npm run bench`）：4 条 WebSocket × 28 条流 = 112 流、每流 256 KiB、本地同进程 echo；约 1.25s、双向聚合约 45 MiB/s、收发字节一致、最大帧 32772 字节、0 错误，关闭后 `relay_connections_active=0` / `relay_streams_active=0`。同进程 RSS 增量（约 126 MiB）包含压测客户端缓冲，不作为服务端独立内存结论；上线前应在目标 Koyeb 实例上按真实出口复测。
- 服务端→客户端流控评估见 [统一多路复用隧道协议.md](统一多路复用隧道协议.md) 第 10 节（暂不改变协议帧；Workers 侧无 bufferedAmount/信用窗口是已知架构风险）。

## 6. 后续建议

1. 在真实 Koyeb 环境实测 30 分钟长连接、scale-to-zero 首次唤醒耗时与出口 IP 稳定性，再按数据调整 `RELAY_MAX_CONNS`、每 IP 限制与心跳间隔。
2. 客户端继续完善自动重连 / 退避（按错误码区分流级与连接级），并在中间层断链时识别 `CLOSED` 后重拨。
3. 若 Koyeb 无法直接提供稳定静态出口，按需要部署固定上游代理并配置 `RELAY_EGRESS_PROXIES`；按业务域名拆分 `RELAY_EGRESS_PROXY_HOSTS` 以控制成本。
