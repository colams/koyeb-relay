# 出口地区选择与通用出网探针（Node / Koyeb 版）

> 更新：2026-12-28  
> 适用：本仓库 NestJS / Node 版（Koyeb 部署）。

## 0. 能力边界

- Cloudflare Workers 的 Placement Hints（`placement.region`）是 Workers 运行时专属能力，本仓库（Node/Koyeb）无法使用，也不实现它。Workers 版实现见外部仓库 `cloudflare-relay`。
- Node 版的等价落地是**区域网关**：在目标 Koyeb Region 分别部署同一镜像的区域 relay，网关按 `?region=<id>` 把 HTTP 与 WebSocket Upgrade 转发给对应区域 relay。出口地区由区域 relay 所在的 Koyeb Region 决定；Koyeb/平台出口 IP 的地理位置不保证严格等于机房所在国，最终以通用探针或目标侧观测为准。
- 通用出网探针 `/debug/egress` 用于验证实际出口，见第 3 节。

## 1. 区域网关

### 1.1 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `RELAY_REGIONS` | 未设置 | JSON 对象 `{"us":"https://relay-us.example.com","sg":"https://relay-sg.example.com"}`：region id → 区域 relay 基础 URL。URL 必须是 `http:`/`https:`，不能带路径、查询、片段或凭据。未设置/空对象时区域路由关闭，`?region=` 被忽略（旧行为）。 |
| `RELAY_REGION_PARAM` | `region` | 查询参数名。 |

- 区域 id 规则：`^[a-z0-9][a-z0-9_-]{0,31}$`；非法配置启动失败。
- 网关与所有区域节点必须使用相同的 `RELAY_COLAMS`（按需相同的 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS` 等）；区域节点**不要**配置 `RELAY_REGIONS`。

### 1.2 路由行为

- 不带 region 参数或参数为空：网关本机处理（不转发）。
- 命中区域：在通过网关的 `X-Relay-Colams` 门禁后，网关把原始 HTTP 请求或 WebSocket Upgrade 转发到对应区域节点的 `http(s)://<base>/<path>?<原查询参数剔除 region>`。保留 Upgrade、`X-Relay-Colams`、`Authorization` 等请求头，不消费请求体；Bearer 校验、全局并发、host/port 校验与隧道逻辑由区域节点执行。
- 网关会对转发的 Upgrade 应用网关侧的每 IP 并发/速率限制（客户端 IP 按 `RELAY_TRUST_PROXY_HOPS` 解析）。区域节点如需同样按真实客户端 IP 限流，请设置 `RELAY_TRUST_PROXY_HOPS=2`（Koyeb 边缘 + 网关各追加一层）；否则区域节点看到的是网关出口 IP。
- 未知 region（例如 `?region=xx`）：先过 `X-Relay-Colams`，然后 HTTP 返回 400 `{"error":"unknown_region","region":"xx","available":["sg","us"]}`；Upgrade 返回 HTTP 400（JSON 同上）。
- 区域节点不可达/超时（转发超时 30s）：HTTP/Upgrade 返回 502 `{"error":"region_forward_failed","region":"..."}`；不会静默回退本机。
- 转发会剔除网关自己的 region 查询参数，其他查询参数保留；不跟随重定向。

### 1.3 部署示例

1. 在目标 Koyeb Region（例如 was / fra / sin）分别部署同一仓库镜像的区域节点：环境变量设置相同的 `RELAY_COLAMS`（可选 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS`），**不设置** `RELAY_REGIONS`；健康检查仍为 `GET /healthz`。
2. 在网关节点设置区域映射，例如：

~~~bash
RELAY_REGIONS='{"us":"https://<us-service>.koyeb.app","sg":"https://<sg-service>.koyeb.app"}'
RELAY_REGION_PARAM=region
~~~

3. 客户端按目标选择 region，不要把 region 拼进全局唯一的 `relayWsUrl`（只对需要指定地区的连接带参数）：

~~~text
wss://<gateway>/tunnel?region=us
~~~

4. 验证请求确实到达区域节点（`/healthz` 免 colams；区域节点需可被网关访问）：

~~~bash
curl -sS "https://<gateway>/healthz?region=us"                     # 200 {"ok":true} 来自区域节点
curl -sS "https://<gateway>/healthz?region=unknown"                # 400 unknown_region
~~~

## 2. 客户端区域选择建议

- 由客户端按目标 host 或业务策略决定 region；当前协议没有网关按目标 host 自动选区域的规则。
- 区域节点出口地区是否符合预期，用 `/debug/egress?region=<id>`（区域节点需开启调试探针）或目标侧观测确认。
- Koyeb 单实例部署不需要此功能；区域网关是可选的横向扩展/出口选择手段。

## 3. 通用出网探针（`/debug/egress`）

`/debug/egress` 是一个可选、默认关闭的通用出网探针路由：relay 按部署方配置的 URL 与请求方法，向指定探针地址发起一次请求，并把上游的状态码、`content-type` 与正文原样返回。它用于在部署后确认 relay 实例实际从哪个出口访问外部服务，不内置任何第三方探针地址。

### 3.1 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RELAY_DEBUG_ENABLED` | `false` | 设为 `true` 才挂载 `/debug/egress`；仍需要 `X-Relay-Colams` 门禁。 |
| `RELAY_EGRESS_CHECK_URL` | 未设置 | 探针地址，必须是 `http:` 或 `https:`；未设置或为空时即使开启调试路由也不挂载（404）。 |
| `RELAY_EGRESS_CHECK_METHOD` | `GET` | 请求探针使用的方法，只允许 `GET` / `POST`（大小写不敏感）。 |

启动时校验：非法 URL、非 http(s) 协议或非法 method 会直接报配置错误并退出；错误信息不打印 URL 的值。

### 3.2 路由行为

- 仅在 `RELAY_DEBUG_ENABLED=true` 且 `RELAY_EGRESS_CHECK_URL` 非空时存在；否则 `/debug/egress` 返回 404。
- **不在 `X-Relay-Colams` 豁免路径内**：必须带正确的 `X-Relay-Colams`，否则返回 403 `{"error":"colams_required"}`。
- 入口接受任意 HTTP 方法；relay 对上游固定使用 `RELAY_EGRESS_CHECK_METHOD`。不向探针转发客户端请求头与请求体，也不把探针 URL 写入日志或错误响应。
- 原样返回上游状态码、`content-type`（缺失时用 `application/json; charset=utf-8`）与正文，并加 `cache-control: no-store`。
- 上游请求 10s 超时或网络失败：返回 502 `{"error":"debug_egress_failed"}`，不返回内部异常详情。
- 挂载在网关时带 `?region=<id>` 会被区域网关转发到区域节点的同路径（区域节点需自行开启并配置探针）；不带 region 时查询本机出口。
- 不出现在 OpenAPI / Swagger 文档中（`@ApiExcludeController()`）。

### 3.3 启用与验收

~~~text
RELAY_DEBUG_ENABLED=true
RELAY_EGRESS_CHECK_URL=https://<probe-host>/<probe-path>
RELAY_EGRESS_CHECK_METHOD=GET
~~~

~~~bash
# 本机出口；返回探针的状态码/正文（附 cache-control: no-store）
curl -sS -D - -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<gateway>/debug/egress"

# 指定区域节点出口（网关已配置 RELAY_REGIONS，且区域节点已开启探针）
curl -sS -H "X-Relay-Colams: $RELAY_COLAMS" \
  "https://<gateway>/debug/egress?region=us"

# 不带门禁头：403 {"error":"colams_required"}
curl -sS -o /dev/null -w '%{http_code}\n' "https://<gateway>/debug/egress"
~~~

验收清单：

- [ ] 开启并配置探针后，带正确 `X-Relay-Colams` 的请求能返回探针结果，出口 IP/地区与预期一致。
- [ ] 不带/带错 `X-Relay-Colams` 的请求返回 403。
- [ ] 未开启 `RELAY_DEBUG_ENABLED` 或未配置 `RELAY_EGRESS_CHECK_URL` 时返回 404。
- [ ] 配置 `RELAY_REGIONS` 时：`/healthz?region=<id>` 到达对应区域节点、未知 region 返回 400、区域节点不可达返回 502。
- [ ] 反复（跨几分钟/跨天）查询结果稳定，符合当前 Koyeb Region 的实际出口；如不一致，按部署平台出口策略排查。
- [ ] 验收完成后关闭 `RELAY_DEBUG_ENABLED`。

## 4. 安全注意

- 探针 URL 可能包含敏感查询参数：只通过部署平台的 Secret / 环境变量注入，不要提交真实值到仓库。
- 生产环境保持 `RELAY_DEBUG_ENABLED=false`；调试路由的唯一门槛是 `X-Relay-Colams`，`colams` 泄露时攻击者可以让 relay 请求这个固定 URL（无法改成任意地址）。
- 探针地址应由部署方可信、可控；不要填写云平台元数据或内部管理接口等敏感地址。
- 区域网关的 `RELAY_REGIONS` 是部署方控制的固定白名单，不会把用户输入当作任意 URL 代理；但仍应只配置自己控制的区域节点。

## 5. 相关文件

- 实现：[src/gateway/region-router.ts](../src/gateway/region-router.ts)、[src/controllers/debug.controller.ts](../src/controllers/debug.controller.ts)、[src/config.ts](../src/config.ts)、[src/app.module.ts](../src/app.module.ts)、[src/tunnel/tunnel-hub.ts](../src/tunnel/tunnel-hub.ts)
- 测试：[test/region-router.spec.ts](../test/region-router.spec.ts)、[test/debug-egress.spec.ts](../test/debug-egress.spec.ts)、[test/config.spec.ts](../test/config.spec.ts)
- 配置项与路由速查：[README.md](../README.md)
