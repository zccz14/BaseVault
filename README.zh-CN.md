# BaseVault

**为新 APP 一键搭建一整套 Serverless USDC 链上出入金基础设施。**

[English](./README.md) · 简体中文

从 [Norm](https://github.com/No-Trade-No-Life/norm)（`norm.ntnl.io`）主网生产实践抽离而来，去掉全部业务耦合，做成独立、通用、开箱即用的开源链上支付底座。

只需部署 **3 个极简不可升级合约** + **1 个无状态 Cloudflare Worker + 1 个 D1 数据库（零 Durable Object、零 Cron）**，任何新 APP（AI SaaS、交易所、预测市场、游戏、API 网关、创作者平台）即可在几分钟内拥有：

- **全 EVM 同址无私钥充值地址**：通过 Nick's Factory 确定性 `CREATE2` 部署 `BaseVaultDepositRouter`，同一 `slot_id` 在 Base / Arbitrum / OP Mainnet / Polygon / Ethereum / Avalanche 上获得**完全相同的同一个 `0x...` 专属充值地址**，直接支持交易所提币，未来加开新链永不改地址。
- **零扫链、零后台轮询进程**：单调水表 `cumulative = totalDeposited[slot] + USDC.balanceOf(addr)`，Worker 只需每链发 1 次 `eth_call` 即可原子对账，无需 7×24 扫链服务，也无需用户填 TxHash。
- **Base 单池统一流动性 + 0 协议费 CCTP 回流**：全站资金统一沉淀在 Base 不可升级 `BaseVault`；Arbitrum / OP / Polygon 等源链余额经 Circle **CCTP v2 Standard Transfer（`maxFee = 0`）** 攒批销毁并 100.000000% 足额铸入 Base，零流动性割裂。
- **全 EVM 跨链提现（免运维目标链 Gas）**：`BaseVaultCctpRouter` 经 Circle **CCTP v2 + Forwarding Service** 自动在目标链铸造原生 USDC，无需在任何目标链维护 Gas 钱包，且保留 `destinationCaller = 0` 无许可自领逃生通道。
- **无状态 D1 代发中继 + 永久 EIP-712 逃生支票（无 DO、无 Cron）**：利用 D1 单主强一致 SQLite 做链级短租约锁与 Nonce 分配，金库现金不足时单笔原子执行 `sweepAndWithdraw` 归集并出金；提现完全异步非阻塞，由下游提现页或业务后端轮询 `POST /api/v1/withdrawals/:id/refresh`（或批量 `POST /api/v1/relayer/tick`）推进确认；同时签发无过期 EIP-712 支票，用户可随时链上自领。
- **极简清晰边界（消费账本留在业务系统）**：BaseVault 只负责链上资金进出（槽位地址、单调水表、幂等提现执行），**不托管业务消费账本、不做单用户余额拦截**——你的业务扣款和订单/用量记录留在你自己的同一个本地数据库事务里，零分布式事务。
- **公开储备验资 + 内嵌 Web 控制台**：单源嵌入 React/Tailwind 控制台，公开实时核验 `BaseVault 链上 USDC + 待归集 + 在途 CCTP` 与全站净流入守恒。

---

## 部署前需要准备什么

在正式上线（或在 Base Sepolia 测试网演练）之前，请先准备好以下四项：

### 1. 两把严格角色隔离的 EVM 钱包

切勿把出金签名和代付 Gas 混在同一把私钥上。BaseVault 将两把钱包的权限与风险彻底隔离：

| 钱包 / Secret | 职责 | 需要充 Gas 吗？ | 风险等级与保管要求 |
| :--- | :--- | :---: | :--- |
| **出纳签名钱包**<br>`WITHDRAW_SIGNER_KEY` → 合约不可变 `BaseVault.SIGNER` | 仅做链下 EIP-712 提现支票签名，**从不上链发交易** | **不需要（0 ETH）**<br>*不要往里面充任何资产* | **高风险** —— 掌握金库全部出金放款权限，且地址写死在不可升级合约中（更换必须重部署新 `BaseVault`）。务必离线冷备份、绝不与其他用途混用、绝不提交到 Git。 |
| **Gas 赞助中继钱包**<br>`RELAYER_ETH_KEY` → 无状态中继 | 无权限代发链上交易（`withdraw`、`sweepBatch`、`sweepAndWithdraw`、`receiveMessage`） | **只需少量 Gas**<br>Base 约 `$2–$5` ETH；<br>若启用多链充值，每条源链各放 `$1–$2` 原生 Gas 币 | **低风险** —— 在合约内**零特权**（无法签发支票，也无法篡改收款人）。即使丢失或泄露问题也不大：最大损失严格封顶于钱包内几美元 Gas 余额，且随时可用 `cf workers secrets update` 热换新钱包。 |

> **说明**：执行 `pnpm bootstrap -- --generate-keys-only` 会在本地生成这两把私钥（存入 gitignored 的 `.basevault-bootstrap.json`，权限 `0600`）。部署 3 个合约时还可按需单独传入一次性 `DEPLOYER_KEY`；由于 3 个合约均无任何 `owner`/`admin` 特权，直接复用 `RELAYER_ETH_KEY` 广播部署交易同样安全。

### 2. Cloudflare 账号 + `cf` CLI + D1 数据库

- 一个 [Cloudflare](https://dash.cloudflare.com/) 账号（仅需 Workers + D1，免费套餐即可运行，无需 Durable Objects 或 Cron）。
- 使用新版官方 Cloudflare CLI（`cf`）登录：
  ```bash
  pnpm exec cf auth login
  ```
  *（如果走 GitHub Actions CI/CD 自动发布，则在仓库 Secrets 中配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。）*
- 创建 D1 数据库并记下返回的 UUID：
  ```bash
  pnpm exec cf d1 create --name basevault
  ```

### 3. 本地工具链

- [Node.js 22+](https://nodejs.org/)（推荐 Node 24）、[pnpm](https://pnpm.io/)
- [Foundry](https://book.getfoundry.sh/)（`forge`、`cast`、`anvil`）

### 4. （可选）业务侧对接准备

- 准备好业务后端存放 `API_KEY` 的位置；如需异步到账/提现确认回调，准备一个 HTTPS Webhook 接收地址（配置在 `cloudflare.config.ts` 的 `WEBHOOK_URL` 中，配合 `WEBHOOK_SECRET` 做 HMAC-SHA256 验签）。

---

## 快速开始

```bash
git clone https://github.com/zccz14/BaseVault.git
cd BaseVault
pnpm install

# 1. 运行完整本地校验（19 个 Foundry 合约测试 + TypeScript + 真 Anvil 端到端全链路测试 + cf build）
pnpm check

# 2. 在本地生成角色隔离密钥（存入 .basevault-bootstrap.json，不提交 Git）
pnpm bootstrap -- --generate-keys-only

# 3. 登录 Cloudflare 并创建 D1 数据库，再给 RELAYER_ETH_ADDRESS 充少量 Gas（出纳钱包保持 0 ETH 并离线冷备！）
pnpm exec cf auth login
pnpm exec cf d1 create --name basevault   # 记下返回的 UUID

# 4. 一键部署到 Base Sepolia 测试网，或主网（Base + Arbitrum + OP + Polygon）
pnpm bootstrap -- --network base-sepolia --d1-id <YOUR_D1_UUID>
pnpm bootstrap -- --network mainnet --d1-id <YOUR_D1_UUID>
```

## 3 个接口完成业务系统对接（零分布式事务）

1. **拿统一充值地址**：`GET /api/v1/deposits/:slotId`（离线 `CREATE2` 派生，0 RPC）
2. **抄单调水表入账**：`POST /api/v1/deposits/:slotId/sync` → 在业务系统自己的本地数据库事务里按 `cumulative_usdc_raw` 乐观锁推进水表并给用户加余额，天然精确一次（Exactly-Once）。
3. **幂等发起提现**：业务系统先在自己的本地数据库事务里扣余额并落唯一 `withdrawal_id`，再调用 `POST /api/v1/withdrawals`（传入 `{ id, rail, mode, recipient, amount_usdc_raw }`），支持无限次安全重试，链上 `used[withdrawId]` 硬防双花。

完整文档：
- [`docs/architecture.md`](docs/architecture.md) — 架构、信任边界（`WITHDRAW_SIGNER_KEY` 不可能三角显式说明）与三合约不变量
- [`docs/api.md`](docs/api.md) — HTTP API、错误码与 HMAC-SHA256 Webhook 验签说明
- [`docs/deploy.md`](docs/deploy.md) — 部署前准备清单、测试网 / 主网 `cf` CLI 一键与手工部署、后续加链与 CI/CD 运维指南
