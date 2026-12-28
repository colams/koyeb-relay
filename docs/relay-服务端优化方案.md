# Relay 服务端出口稳定性优化方案（服务端已落地）

> 更新：2026-12-28  
> 状态：**本仓库服务端可落地的部分已实施**（通用出口探针、会话粘性出口代理、握手阶段连接保活、每 IP 限流、指标、区域网关、生产安全基线）。平台固定出口 IP（A1）与客户端（桌面端仓库）的自动重连 / 池 TTL 扩容仍需在对应基础设施或仓库完成。  
> 适用范围：本仓库 Node.js relay 服务端。

## 1. 问题与观测

客户端做了建连并发配额与预热 WS 池优化后，部分按出口 IP 校验的签名 URL 仍会间歇失败。根因是服务端出口 IP 轮换，客户端无法单独根治。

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
- 新增可选会话标识 `sessionId`：升级请求头 `X-Relay-Session` 或 connect 帧的可选 `sessionId` 字段（1–128 个可打印非空格字符），已写入 [protocol-v1.json](../protocol-v1.json) 与协议规范。
- 同一 `sessionId` 对代理列表做 rendezvous hashing，固定选到同一代理；代理列表不变时，重连 / 进程重启仍保持同一映射（无需共享存储）。未传 sessionId 时使用第一个代理。
- 出口代理连接直接向代理发 `CONNECT <已校验的 IP>:<port>`，保留 SSRF 已校验 IP 的约束；支持代理 Basic 认证，不把含凭据的代理 URL 写入日志或错误响应。

> **仍然不能把 `X-Relay-Colams` 当会话标识**：它是所有客户端共享的门禁密钥，不是每客户端 / 设备唯一的会话 ID；用它哈希会把同一 `colams` 下的所有设备绑到同一个代理，更换 `colams` 会让所有会话一起迁移。必须使用独立的稳定 sessionId（登录态 / 设备 ID 派生）。

### 2.2 未由代码自动完成的部分

- **A1 单静态出口**：依赖部署平台提供固定出口 IP；需要在 Koyeb 控制台确认能力并使用专用出口 / 上游代理。本仓库通过“配置一个代理列表或单一代理”即可走固定上游出口，但代理本身需部署方提供。
- **A3 粘性缓存**：当前采用无状态 rendezvous hashing，不依赖共享存储；只有代理列表频繁扩缩容或需要跨不同 sessionId 迁移时，才需要共享存储 / TTL。

### 2.3 验收

1. 连续通过 `/debug/egress` 查询出口，确认与所配代理 / 节点一致。
2. 同一客户端带相同 `sessionId` 多次连接，走同一代理（`relay_egress_proxy_connections_total{result="ok"}` 增加，代理侧记录到同一出口）。
3. 代理不可用 / 返回非 200 时，`relay_tunnel_errors_total{code="CONNECT_FAILED"}` 或 `CONNECT_TIMEOUT` 增加且客户端收到对应错误帧；不会静默直连。

## 3. 方案 B：握手阶段连接保活（服务端已落地）

### 3.1 已实施

- `awaiting_connect` 阶段按 `poolPingIntervalMs=5000ms` 发送 WebSocket ping；收到客户端 pong 会重置空闲计时器（默认 `handshakeTimeoutMs=10000ms`）。
- 新增 `awaitingMaxLifetimeMs=300000ms` 绝对最大等待：即使持续 pong，超过后仍以 `HANDSHAKE_TIMEOUT / 1008` 关闭，防止连接无限占用。
- 相关常量已加入 [protocol-v1.json](../protocol-v1.json) 的 `poolPingIntervalMs` / `awaitingMaxLifetimeMs`，并由 `test/protocol-v1.spec.ts` 与 `test/tunnel-hub.spec.ts` 覆盖；新语义已写入 [协议-v1-契约规范.md](协议-v1-契约规范.md)。
- 客户端（桌面端仓库）仍需把预热池 TTL 提升到 30–60s 并做取用前健康检查；这部分跨仓库，不在本仓库代码内。

### 3.2 风险控制

- 空闲 WS 占用服务端 FD 与内存：已有全局 `RELAY_MAX_CONNS`（默认 64）、每 IP 并发（默认 32）与每分钟建连速率限制（默认 120）兜底。
- 平台或中间代理的空闲连接超时通常 60–100s；ping 保活需根据实际链路调整 `poolPingIntervalMs`（必须小于 `handshakeTimeoutMs`）。
- 生产验收后建议观察 `relay_connections_active`、`relay_upgrade_rejections_total` 指标，按实测调整限制。

## 4. 长期演进（多路复用）

- 本仓库当前协议 v1 **没有多路复用**：一条 WebSocket 对应一条目标 TCP 连接。
- Workers 版本在外部仓库 `cloudflare-relay` 已采用统一多路复用协议；本仓库 Node 版尚未改造，不得混用两边的帧格式。多路复用是破坏性协议变更，需要双端同步升级与单独规范。

## 5. 其他已落地的 Koyeb 优化

- 每 IP 并发上限（`RELAY_MAX_CONNS_PER_IP`，默认 32，0 关闭）与每分钟建连速率限制（`RELAY_CONNECT_RATE_PER_MINUTE`，默认 120，0 关闭），超限返回 HTTP 429。
- `RELAY_TRUST_PROXY_HOPS`（默认 1）安全解析 `X-Forwarded-For` 右侧客户端 IP；直连部署设 0。
- `GET /metrics` Prometheus 文本指标（受 `X-Relay-Colams` 保护）：活动连接、拒绝原因、错误码、字节数、DNS / 连接尝试、背压、出口代理尝试等。
- 区域网关（`RELAY_REGIONS` + `RELAY_REGION_PARAM`）：Koyeb 多 Region 部署区域 relay，网关按 `?region=<id>` 转发 HTTP / Upgrade；见 [egress-region-placement.md](egress-region-placement.md)。
- 生产安全基线：`NODE_ENV=production` 强制非默认 `RELAY_COLAMS`，未显式配置时默认关闭在线文档；默认 `RELAY_MAX_CONNS` 降至 64 以更贴合 Koyeb 低配实例。
- 默认关闭 `/debug/egress`；验收后请保持关闭。

## 6. 后续建议

1. 在真实 Koyeb 环境实测 30 分钟长连接、scale-to-zero 首次唤醒耗时与出口 IP 稳定性，再按数据调整 `RELAY_MAX_CONNS`、每 IP 限制与保活间隔。
2. 桌面端仓库补自动重连 / 退避与池 TTL 扩容，并在中间层断链时识别 `CLOSED` 重拨。
3. 若 Koyeb 无法直接提供稳定静态出口，按需要部署固定上游代理并配置 `RELAY_EGRESS_PROXIES`；按业务域名拆分 `RELAY_EGRESS_PROXY_HOSTS` 以控制成本。
