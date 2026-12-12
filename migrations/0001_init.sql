-- BaseVault minimal on-chain settlement state (5 light tables, zero business ledger, zero Durable Objects).
-- Business apps keep user balances, spend ledgers, and order state inside their own local DB transactions.

-- 1. Observed deposit slot watermarks per (slot_id, rail):
--    tracks unswept balances for batch sweeping and global on-chain reserve reconciliation.
CREATE TABLE deposit_slots (
  slot_id                 TEXT NOT NULL,
  rail                    TEXT NOT NULL,
  slot_hex                TEXT NOT NULL,
  deposit_address         TEXT NOT NULL,
  observed_cumulative_raw INTEGER NOT NULL DEFAULT 0,
  unswept_usdc_raw        INTEGER NOT NULL DEFAULT 0,
  updated_at              INTEGER NOT NULL,
  PRIMARY KEY (slot_id, rail)
) WITHOUT ROWID;

CREATE INDEX deposit_slots_rail_unswept ON deposit_slots(rail, unswept_usdc_raw DESC);

-- 2. Idempotent withdrawal execution table keyed by the caller's withdrawal `id`:
--    persists permanent EIP-712 vouchers (escape hatch), relayer tx hashes, and CCTP forwarding progress.
--    `kind = 'user'` counts as user outflow; `kind = 'rebalance'` records internal hot->cold treasury drains
--    so reserve conservation (`deposits - user_withdrawals == vault + unswept + in_flight + cold`) stays exact.
--    Intentionally stores NO user/account ownership or balance checks.
CREATE TABLE withdrawals (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'rebalance')),
  withdraw_id_hex    TEXT NOT NULL UNIQUE,
  rail               TEXT NOT NULL,
  mode               TEXT NOT NULL CHECK (mode IN ('relay', 'self')),
  recipient          TEXT NOT NULL,
  amount_usdc_raw    INTEGER NOT NULL,
  voucher_sig        TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'confirmed', 'self_claim', 'failed')),
  tx_hash            TEXT,
  last_error         TEXT,
  cctp_salt_hex      TEXT,
  cctp_dest_domain   INTEGER,
  cctp_max_fee_raw   INTEGER,
  cctp_min_finality  INTEGER,
  cctp_hook_data     TEXT,
  cctp_dest_tx_hash  TEXT,
  cctp_forward_state TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE INDEX withdrawals_created ON withdrawals(created_at DESC);
CREATE INDEX withdrawals_relay_active ON withdrawals(status, mode, created_at);

-- 3. In-flight 0-fee CCTP v2 Standard sweeps from spoke EVM chains back into BaseVault:
--    tracks burning -> attesting -> minting -> confirmed so reserve math stays exact to the microdollar.
CREATE TABLE cctp_sweeps (
  id              TEXT PRIMARY KEY,
  rail            TEXT NOT NULL,
  source_domain   INTEGER NOT NULL,
  source_chain_id INTEGER NOT NULL,
  amount_usdc_raw INTEGER NOT NULL,
  source_tx_hash  TEXT NOT NULL UNIQUE,
  base_tx_hash    TEXT,
  status          TEXT NOT NULL CHECK (status IN ('burning', 'attesting', 'minting', 'confirmed', 'failed')),
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX cctp_sweeps_status ON cctp_sweeps(status, created_at);

-- 4. Per-chain relayer lease lock + monotonic nonce state in D1 (replaces Durable Object serialization).
CREATE TABLE relayer_chains (
  chain_id    INTEGER PRIMARY KEY,
  next_nonce  TEXT,
  lease_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL
) WITHOUT ROWID;

-- 5. Pending sweep slot bundles keyed by tx hash, cleared atomically once the tx confirms.
CREATE TABLE relayer_swept_txs (
  tx_hash         TEXT PRIMARY KEY,
  rail            TEXT NOT NULL,
  slot_hexes_json TEXT NOT NULL,
  created_at      INTEGER NOT NULL
) WITHOUT ROWID;
