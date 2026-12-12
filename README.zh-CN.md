# BaseVault

**为新 APP 一键搭建一整套 Serverless USDC 链上出入金基础设施。**

[English](./README.md) · 简体中文

从 [Norm](https://github.com/No-Trade-No-Life/norm)（`norm.ntnl.io`）主网生产实践抽离而来，去掉全部业务耦合，做成独立、通用、开箱即用的开源链上支付底座。

只需部署 **3 个极简不可升级合约** + **1 个 Cloudflare Worker（D1 + SQLite Durable Object）**，任何新 APP（AI SaaS、交易所、预测市场、游戏、API 网关、创作者平台）即可在几分钟内拥有：

- **全 EVM 同址无私钥充值地址**：通过 Nick's Factory 确定性 `CREATE2` 部署 `BaseVaultDepositRouter`，同一 `slot_id` 在 Base / Arbitrum / OP Mainnet / Polygon / Ethereum / Avalanche 上获得**完全相同的同一个 `0x...` 专属充值地址**，直接支持交易所提币，未来加开新链永不改地址。
- **零扫链、零后台轮询进程**：单调水表 `cumulative = totalDeposited[slot] + USDC.balanceOf(addr)`，Worker 只需每链发 1 次 `eth_call` 即可原子对账，无需 7×24 扫链服务，也无需用户填 TxHash。
- **Base 单池统一流动性 + 0 协议费 CCTP 回流**：全站资金统一沉淀在 Base 不可升级 `BaseVault`；Arbitrum / OP / Polygon 等源链余额经 Circle **CCTP v2 Standard Transfer（`maxFee = 0`）** 攒批销毁并 100.000000% 足额铸入 Base，零流动性割裂。
- **全 EVM 跨链提现（免运维目标链 Gas）**：`BaseVaultCctpRouter` 经 Circle **CCTP v2 + Forwarding Service** 自动在目标链铸造原生 USDC，无需在任何目标链维护 Gas 钱包，且保留 `destinationCaller = 0` 无许可自领逃生通道。
- **无权限代发中继 + 永久 EIP-712 逃生支票**：单实例 `RelayerDO`（Cloudflare SQLite Durable Object）串行分配 Nonce，金库现金不足时单笔原子执行 `sweepAndWithdraw` 归集并出金；每笔提现同时签发无过期 EIP-712 支票，用户可随时链上自领。
- **极简清晰边界（消费账本留在业务系统）**：BaseVault 只负责链上资金进出（槽位地址、单调水表、幂等提现执行），**不托管业务消费账本、不做单用户余额拦截**——你的业务扣款和订单/用量记录留在你自己的同一个本地数据库事务里，零分布式事务。
- **公开储备验资 + 内嵌 Web 控制台**：单源嵌入 React/Tailwind 控制台，公开实时核验 `BaseVault 链上 USDC + 待归集 + 在途 CCTP` 与全站净流入守恒。

---

## 快速开始

```bash
git clone https://github.com/zccz14/BaseVault.git
cd BaseVault
pnpm install

# 运行完整本地校验（19 个 Foundry 合约测试 + TypeScript + 真 Anvil 端到端全链路测试 + 前端构建）
pnpm check

# 生成角色隔离密钥（本地保存，不提交 Git）
pnpm bootstrap -- --generate-keys-only

# 一键部署到 Base Sepolia 测试网，或主网（Base + Arbitrum + OP + Polygon）
pnpm bootstrap -- --network base-sepolia
pnpm bootstrap -- --network mainnet
```

## 3 个接口完成业务系统对接（零分布式事务）

1. **拿统一充值地址**：`GET /api/v1/deposits/:slotId`（离线 `CREATE2` 派生，0 RPC）
2. **抄单调水表入账**：`POST /api/v1/deposits/:slotId/sync` → 在业务系统自己的本地数据库事务里按 `cumulative_usdc_raw` 乐观锁推进水表并给用户加余额，天然精确一次（Exactly-Once）。
3. **幂等发起提现**：业务系统先在自己的本地数据库事务里扣余额并落唯一 `withdrawal_id`，再调用 `POST /api/v1/withdrawals`（传入 `{ id, rail, mode, recipient, amount_usdc_raw }`），支持无限次安全重试，链上 `used[withdrawId]` 硬防双花。

完整文档：
- [`docs/architecture.md`](docs/architecture.md) — 架构、信任边界（`WITHDRAW_SIGNER_KEY` 不可能三角显式说明）与三合约不变量
- [`docs/api.md`](docs/api.md) — HTTP API、错误码与 HMAC-SHA256 Webhook 验签说明
- [`docs/deploy.md`](docs/deploy.md) — 测试网 / 主网一键与手工部署、后续加链与 CI/CD 运维指南
