# BaseVault

**为新 APP 一键搭建一整套 Serverless USDC 链上出入金基础设施。**

[English](./README.md) · 简体中文

从 [Norm](https://github.com/No-Trade-No-Life/norm)（`norm.ntnl.io`）主网生产实践抽离而来：**3 个极简不可升级合约** + **1 个无状态 Cloudflare Worker + 1 个 D1 数据库**（零 Durable Object、零 Cron、零扫链进程）。

---

## 一条命令部署完毕（`pnpm up`）

只需提前准备好 **2 把分开的 EVM 钱包**（不需要记别的配置）：

1. **出纳钱包 `WITHDRAW_SIGNER_KEY`**：**不需要充任何 Gas（0 ETH）**，仅链下签发提现支票。*随时可用 `pnpm rotate-signer` 零中断换钥（充值地址不变、合约不重部署）；可选填离线冷公钥 `AUTHORITY_ADDRESS` 与热冷水位 `COLD_TREASURY_ADDRESS` / `HOT_FLOAT_MAX_RAW` 把热池风险物理封顶。*
2. **Gas 赞助钱包 `RELAYER_ETH_KEY`**：**合约内零特权**，Base 上放约 `$3` ETH（若同时开 Arbitrum / OP / Polygon 多链充值，各链再放 `$1–$2` 原生 Gas）。*丢了问题也不大，随时可热换。*

装好 [Node.js 22+](https://nodejs.org/)、[pnpm](https://pnpm.io/)、[Foundry](https://book.getfoundry.sh/) 并准备一个 [Cloudflare](https://dash.cloudflare.com/) 账号后，**直接一条命令跑完**：

```bash
git clone https://github.com/zccz14/BaseVault.git
cd BaseVault && pnpm install

# 方式一：直接传两把私钥运行（也可填入 .env 后直接跑 pnpm up，见 .env.example）
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm up

# 只先上 Base 主网（未来再加 Arbitrum / OP / Polygon 充值地址永不变）：
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm up -- --base-only

# Base Sepolia 测试网演练：
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm up -- --testnet
```

整条命令**零断点、可断点续跑**，不需要手动建 D1、不需要复制 UUID、不需要分步推 Secret：
1. 自动检查 Cloudflare 登录态（未登录会自动拉起 `cf auth login`）；
2. 自动预检各目标链 Gas 余额，缺哪条链提前清晰提示；
3. 自动部署（或跳过已部署的）3 个不可升级合约（`BaseVault`、全链同址 `BaseVaultDepositRouter`、`BaseVaultCctpRouter`）；
4. 自动查找或创建 Cloudflare D1 数据库、回填 `cloudflare.config.ts`、执行 D1 迁移、`cf build` 并一键原子发布 Worker 与全部 Secrets；
5. 部署完成后直接打印 `API_KEY` 和合约地址，拿去接业务即可。

---

## 3 个接口接入业务系统（零分布式事务）

BaseVault 不存用户消费账本，你的业务扣款留在你自己的本地数据库事务里（所有金额为 6 位小数 USDC 整数，`1_000_000 = $1.00`）：

1. **拿全 EVM 同址充值地址**：`GET /api/v1/deposits/:slotId`（Base / Arbitrum / OP / Polygon / Ethereum / Avalanche 同一 `0x...` 地址）
2. **抄单调水表入账**：`POST /api/v1/deposits/:slotId/sync` → 在业务本地 DB 事务里乐观锁推进水表并给用户加余额，天然精确一次
3. **异步幂等提现**：业务本地 DB 事务扣余额并写唯一 `withdrawal_id` → 调用 `POST /api/v1/withdrawals` 发起，下游轮询 `POST /api/v1/withdrawals/:id/refresh`（或批量 `POST /api/v1/relayer/tick`）推进至 `confirmed`

---

## 本地完整测试与深入文档（部署完再看也不迟）

```bash
pnpm check   # 19 个 Foundry 合约测试 + TypeScript + 真 Anvil 端到端测试 + cf build
```

- [`docs/deploy.md`](docs/deploy.md) — 两把钱包风险隔离详解、后续加链、热换 Relayer 钱包、手工分步部署与 CI/CD
- [`docs/architecture.md`](docs/architecture.md) — 架构、信任边界（`WITHDRAW_SIGNER_KEY` 不可能三角显式说明）与三合约不变量
- [`docs/api.md`](docs/api.md) — HTTP API、错误码与 HMAC-SHA256 Webhook 验签说明
