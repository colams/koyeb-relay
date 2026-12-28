# docs 索引

> 更新：2026-12-28（Koyeb / Node 服务端已迁移到统一多路复用协议）

| 文档 | 状态 | 用途 |
| --- | --- | --- |
| [中继使用文档.md](中继使用文档.md) | 现行 | 在线文档入口、鉴权门禁、统一协议 WebSocket 调用示例、错误码速查、排障与安全提醒。 |
| [客户端配置与特有支持.md](客户端配置与特有支持.md) | 现行（客户端对接） | 客户端连接配置、统一协议约定、区域网关、会话粘性出口代理、传输层心跳、限流与验收清单。 |
| [统一多路复用隧道协议.md](统一多路复用隧道协议.md) | 现行 | 统一多路复用协议帧格式、状态机、错误码、常量表与 Node 特有项；机器可读清单在根目录 [protocol.json](../protocol.json)，由测试校验。 |
| [协议-v1-契约规范.md](协议-v1-契约规范.md) | 历史归档（旧协议 v1 已废除） | 旧单流 `connect`/`connected` 协议已于 2026-12-28 废弃，仅保留作历史链接；现行规范见上一行。 |
| [egress-region-placement.md](egress-region-placement.md) | 现行（Node 版） | 区域网关（多 Koyeb Region 出口选择）与通用出网探针 `/debug/egress`；Cloudflare Placement Hints 仅属外部 Workers 仓库。 |
| [relay-服务端优化方案.md](relay-服务端优化方案.md) | 服务端已落地（客户端/平台项待办） | 出口稳定性、会话粘性出口代理、限流、指标与区域网关的设计与落地状态；多路复用迁移记录见其中第 4 节。 |
| [relay-审计报告-2026-12-22.md](relay-审计报告-2026-12-22.md) | 历史记录（F1/F2 已修复） | 2026-12-22 运行时缺陷报告与 2026-12-26 修复记录（旧协议 v1 时期）。 |
| [拆分前全方位审计报告-2026-12-26.md](拆分前全方位审计报告-2026-12-26.md) | 历史归档（拆分前快照） | 拆分前 relay / desktop / Worker 的审计快照；现行状态以 README 与统一协议规范为准。 |
| [relay-audit-repro/README.md](relay-audit-repro/README.md) | 历史回归脚本（协议 v1 时期） | F1/F2、maxPayload 的最小复现脚本（面向旧协议 v1 的 `connect` 首帧），仅作历史参考。 |

仓库根 [README.md](../README.md) 提供本地运行、环境变量、HTTP 路由、Koyeb 优化配置、部署与上线检查清单。

三端共用契约在仓库根：`protocol.json`（协议常量与错误码）与 `security-vectors.json`（host / IP / 直连判定测试向量），与同级 `cloudflare-relay`、`relay-desktop` 逐字节一致；`npm run contract:check` 校验三仓库副本一致，`npm run build && npm run bench` 运行本地离线吞吐压测。
