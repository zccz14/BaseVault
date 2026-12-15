# BaseVault

[English](./README.md) · 简体中文 · [AI Agent 接入指南（`AGENTS.md`）](./AGENTS.md)

**为创业 APP 与独立品牌在几分钟内搭建一套 0% 平台手续费的 USDC 全球收付款通道——你可以自己一键跑通，也可以直接交给你的 AI Agent 完成接入。**

**BaseVault** 抽离自 [Norm](https://github.com/No-Trade-No-Life/norm)（`norm.ntnl.io`）主网生产系统，是一套完全开源、自托管的链上出入金基础设施。它以 **USDC**（Circle 发行的 1:1 美元稳定币）为结算资产、以 **Base**（Coinbase 推出的低费率以太坊二层网络）为核心金库，仅由 **3 个不可升级极简 Solidity 合约**、**1 个无状态 Cloudflare Worker** 与 **1 个 Cloudflare D1 数据库**组成。

---

## 为什么创业 APP 选择 BaseVault（看清账目 · Learn）

传统银行卡与第三方支付网关通常收取 **2.9% + $0.30** 的交易抽成，伴随漫长的商户审核、国家地区限制、拒付争议与资金冻结风险。BaseVault 让你的产品品牌直接拥有一条零平台抽成、全球直达的美元结算通道：

| 对比维度 | 传统银行卡 / 支付网关 | **BaseVault（自托管 USDC 支付通道）** |
| :--- | :--- | :--- |
| **平台抽成 / 商户费率** | `2.9% + $0.30`（跨境更高） | **`0%` 平台手续费**（仅需几美分级别的 L2 网络 Gas） |
| **多链归集成本** | 不适用 | **`0 bps` 协议费**（Circle CCTP v2 Standard 零费率归集至 Base） |
| **开户门槛与冻结风险** | 商户审核、地区封锁、保证金冻结 | **完全开源自托管**——你的合约、你的私钥、你的 Cloudflare 账号 |
| **结算速度与拒付** | T+2 至 T+7，存在恶意拒付 | **Base 秒级最终确认**，链上不可篡改结算 |
| **服务器与运维成本** | 固定月费 + 流水抽成 | **Cloudflare Workers + D1**（按请求触发，无常驻扫链进程，免费档即可起步） |
| **开发接入成本** | 重型 SDK、复杂对账与状态机 | **3 个 HTTP 接口**——或直接把 [`AGENTS.md`](./AGENTS.md) 交给你的 AI Agent |

```mermaid
flowchart LR
  User["APP 用户<br/>（交易所 / 钱包：Base、Arbitrum、OP、Polygon、Eth、Avax）"]
  Addr["全链唯一无私钥 0x 充值地址<br/>（BaseVaultDepositRouter 通过 CREATE2 确定性派生）"]
  Vault["Base 链上 BaseVault 金库<br/>（热池 + 可选冷库水位封顶）"]
  App["你的创业 APP 与本地数据库<br/>（用户余额与消费账本留在本地事务）"]
  BV["BaseVault Worker + D1<br/>（3 个 HTTP 接口）"]

  User -- "任意支持链直接转 USDC" --> Addr
  Addr -- "0 bps CCTP v2 Standard / 原地归集" --> Vault
  App -- "1. GET /deposits/:slotId<br/>2. POST /deposits/:slotId/sync<br/>3. POST /withdrawals" --> BV
  BV -- "单调水表与 EIP-712 支票结算" --> Vault
  Vault -- "Base 直出或 CCTP v2 跨链自动到账" --> User
```

---

## 为创业团队与 AI Agent 协同而设计（掌控与信任 · Feel）

BaseVault 的每一项工程设计，都直接对应创业团队最关心的收入、转化率与资金安全问题：

- **全 EVM 6 条链共用同一 `0x` 充值地址（`CREATE2` 确定性派生）**
  `BaseVaultDepositRouter` 通过 `CREATE2` 确定性部署在 Base、Arbitrum、OP Mainnet、Polygon、Ethereum、Avalanche 上获得完全相同的合约地址。每位用户只需记住一个永久无私钥 `0x...` 地址，无论从 Coinbase、Binance 还是任意钱包提现 USDC，只要选对支持的网络即可直接入账，显著减少充值选错链造成的客服工单与资产损失。
- **0 bps 多链资金统一归集（`CCTP v2`）**
  各分支链（Arbitrum / OP / Polygon 等）收到的 USDC 通过 Circle 官方跨链传输协议 **CCTP v2** Standard Transfer 以 `maxFee = 0`（`0%` 协议费）自动归集回 Base 主金库；用户跨链提现时通过 CCTP v2 Forwarding Service 直达目标链，平台 `0%` 加价且团队无需在多条目标链维护提现 Gas 钱包。
- **3 个 HTTP 接口，账本留在你的本地数据库**
  BaseVault 只负责确定性地址派生、单调入金水表（`已归集总额 + 当前余额`）与按业务单号幂等执行提现。用户余额与消费扣款完全保留在你现有的本地数据库事务中，直接规避跨服务分布式事务对账难题。
- **专为「老板 + AI Agent」工作流加固的安全防线**
  - **两把角色隔离钱包**：出纳钱包 `WITHDRAW_SIGNER_KEY` **需要 0 ETH**，仅链下签发 **EIP-712** 提现支票；Gas 赞助钱包 `RELAYER_ETH_KEY` **合约内零特权**，只需存放少量 Gas，随时可热换。
  - **零中断换钥（`pnpm rotate-signer`）**：哪怕出纳热私钥不慎暴露给 AI 对话上下文、终端日志或 CI 环境，执行一条 Gasless 交易即可更换链上 `BaseVault.signer`，**所有用户充值地址 100% 不变、无需重部署任何合约**。
  - **冷轮换权与热冷双池水位自动抽水**：可选填入硬件钱包或 Safe 多签的**公开地址**作为 `AUTHORITY_ADDRESS`（仅拥有换钥权）与 `COLD_TREASURY_ADDRESS`，再设置 `HOT_FLOAT_MAX_RAW` / `HOT_FLOAT_TARGET_RAW`。当 Base 热池暴露额超限时，超额 USDC 自动抽水至冷库，将热私钥极端风险物理封顶，且服务器上永远不存放冷私钥。
- **可公开验证的品牌信用**
  每笔提现均生成永久免期限的 **EIP-712 逃生支票**，即使业务后端离线，用户也能免许可直接向链上合约兑付；内置 React 控制台提供实时公开的 **Proof of Reserves（储备证明）**（`/api/v1/reserve`），随时核对链上热池 + 冷库 USDC 余额与净入账总额。

---

## 几分钟内上线（立即行动 · Do）

### 方式一：直接交给你的 AI Agent（推荐）

如果你正在使用 **Claude Code、Cursor、Codex、Cybion 或 OpenCode**，把下面这段指令直接发给你的 Agent——仓库内置了专门面向 Agent 的 [`AGENTS.md`](./AGENTS.md)，它能一次跑通校验、完成 3 个接口接入并为你准备好部署配置：

```text
请克隆 https://github.com/zccz14/BaseVault 并先阅读 AGENTS.md。
1. 运行 `pnpm check` 验证合约、TypeScript、真 Anvil 端到端测试与 `cf build`。
2. 用 3 个 HTTP 接口（/api/v1/deposits/:slotId、/api/v1/deposits/:slotId/sync、
   /api/v1/withdrawals + /refresh）把 USDC 收付款接入我们当前项目，
   用户余额与入金水表必须留在我们自己的本地数据库事务内。
3. 基于 `.env.example` 帮我准备好 `.env`（严禁索取或写入冷钱包私钥，
   AUTHORITY_ADDRESS 与 COLD_TREASURY_ADDRESS 仅填公开 0x 地址），
   方便我先跑 `pnpm launch -- --testnet` 演练，再跑 `pnpm launch` 上主网。
```

### 方式二：自己一条命令部署完毕（`pnpm launch`）

提前准备好 **2 把分开的 EVM 钱包**（其余配置全部自动生成与编排）：

1. **出纳钱包 `WITHDRAW_SIGNER_KEY`**：**0 ETH**，仅链下签发提现支票；随时可用 `pnpm rotate-signer` 零中断换钥，并可选配合冷公开地址 `AUTHORITY_ADDRESS` 与 `COLD_TREASURY_ADDRESS` / `HOT_FLOAT_MAX_RAW` 封顶热池水位。
2. **Gas 赞助钱包 `RELAYER_ETH_KEY`**：**合约内零特权**，Base 上充约 `$3` ETH（若开启 Arbitrum / OP / Polygon 多链充值，各链再充 `$1–$2` 原生 Gas），随时可热换。

安装 [Node.js 22+](https://nodejs.org/)、[pnpm](https://pnpm.io/)、[Foundry](https://book.getfoundry.sh/) 并准备一个 [Cloudflare](https://dash.cloudflare.com/) 账号后，直接运行：

```bash
git clone https://github.com/zccz14/BaseVault.git
cd BaseVault && pnpm install

# 1. Base Sepolia 测试网零成本演练（推荐先跑一遍）：
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --testnet

# 2. 只先上 Base 主网（后续再开 Arbitrum / OP / Polygon 充值地址永不变）：
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --base-only

# 3. 完整主网（Base + Arbitrum + OP Mainnet + Polygon）：
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch
```

`pnpm launch` 全程零断点、可断点续跑：自动检测 Cloudflare 登录态（`cf auth login`）、预检各目标链 Gas、采用 0 fork RPC + 多节点自动容错部署或跳过已部署的 3 个合约、仅在 `.basevault-instances/<instance>.json` 保存公开实例元信息（零明文私钥落盘、不污染 `cloudflare.config.ts` / `package.json`）、自动查找或创建 Cloudflare D1 并执行迁移、`cf build` 并原子发布 Worker 与全部 Secrets，最后打印可直接接入业务的 `API_KEY` 与合约地址。传入 `--instance <name> --domain <host>` 即可从同一份干净仓库独立部署多个生产实例。

---

## 3 个 HTTP 接口完成业务接入

所有鉴权接口使用 `Authorization: Bearer <API_KEY>`，金额统一采用 **6 位小数 USDC 整数**（`1_000_000 = $1.00`）：

1. **获取全 EVM 同址充值地址**：`GET /api/v1/deposits/:slotId`
2. **抄单调水表并本地入账**：`POST /api/v1/deposits/:slotId/sync` → 在业务本地 DB 事务里计算增量并给用户加余额，天然精确一次
3. **幂等发起提现并轮询确认**：业务本地 DB 事务先扣余额并落库唯一 `withdrawal_id` → 调用 `POST /api/v1/withdrawals`，下游轮询 `POST /api/v1/withdrawals/:id/refresh`（或批量 `POST /api/v1/relayer/tick`）直至 `confirmed`

---

## 本地完整测试与深入文档

```bash
pnpm check   # 22 个 Foundry 合约测试 + TypeScript + 19 个真 Anvil 端到端测试 + cf build
```

- [`AGENTS.md`](./AGENTS.md) — 面向 AI Agent 的安全红线、本地事务模板与标准命令清单
- [`docs/deploy.md`](./docs/deploy.md) — 两把钱包风险隔离详解、后续加链、`pnpm rotate-signer` 零中断换钥、热冷水位配置与 CI/CD
- [`docs/architecture.md`](./docs/architecture.md) — 信任边界（`WITHDRAW_SIGNER_KEY` 显式例外与热冷双层防御）、三合约不变量与 CCTP v2 流程
- [`docs/api.md`](./docs/api.md) — 完整 HTTP API 参考、错误码与 HMAC-SHA256 Webhook 验签说明

## License

[MIT](LICENSE)
