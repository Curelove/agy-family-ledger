// 商户凭据只从服务端配置取得。表中仅保存对账所需的商户标识和交易号。
export const RECHARGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recharge_orders (
  order_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  amount_fen INTEGER NOT NULL CHECK (amount_fen BETWEEN 1 AND 100000),
  app_id TEXT NOT NULL,
  seller_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('created','expired','credited')),
  trade_no TEXT UNIQUE,
  credit_attempt TEXT,
  qr_code TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recharge_one_open
  ON recharge_orders(group_id,member_id) WHERE status='created';
CREATE INDEX IF NOT EXISTS idx_recharge_member ON recharge_orders(group_id,member_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recharge_group ON recharge_orders(group_id,updated_at DESC);
`;
