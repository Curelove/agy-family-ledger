import { HttpError } from "./ledger-store.mjs";

export { RECHARGE_SCHEMA_SQL } from "./recharge-schema.mjs";

const TTL_MS = 15 * 60_000;
const iso = ms => new Date(ms).toISOString();
const validId = id => typeof id === "string" && /^R[a-f0-9]{32}$/.test(id);
const merchantId = s => typeof s === "string" && /^\d{16}$/.test(s);

function validateAmount(amountFen) {
  if (!Number.isSafeInteger(amountFen) || amountFen < 1 || amountFen > 100000) {
    throw new HttpError(400, "单笔预存金额限 0.01 至 1000 元，最多两位小数");
  }
}

async function merchantFor(groupId, resolver) {
  const cfg = typeof resolver === "function" ? await resolver(groupId) : null;
  if (!merchantId(cfg?.appId) || !merchantId(cfg?.sellerId)) return null;
  return { appId: cfg.appId, sellerId: cfg.sellerId };
}

// 读取和创建订单执行相同条件。预锁账号还必须成功同步过，不能凭未启用的邀请下单。
const ELIGIBLE = `m.status='active' AND m.role='member' AND m.join_stage='active'
  AND m.collection_status='active' AND m.last_seen_at IS NOT NULL AND g.status='active'
  AND EXISTS (SELECT 1 FROM group_settings WHERE group_id=m.group_id AND key='ledger_mode'
              AND value IN ('"prepaid"', 'prepaid'))
  AND (length(m.bound_account_hash)=20 OR (
        EXISTS (SELECT 1 FROM group_settings WHERE group_id=m.group_id AND key='account_isolation_mode'
                AND value IN ('"shared_owner_account"','shared_owner_account'))
        AND EXISTS (SELECT 1 FROM group_settings WHERE group_id=m.group_id AND key='shared_account_hash'
                    AND length(trim(value,'"'))=20)))`;

async function memberContext(store, token) {
  if (typeof token !== "string" || !token.trim()) throw new HttpError(401, "缺少成员凭证");
  const row = await store.db.first(
    `SELECT m.id, m.group_id, (${ELIGIBLE}) AS eligible
       FROM members m JOIN groups g ON g.id=m.group_id
      WHERE m.member_token=? AND m.status='active'`, [token]
  );
  if (!row) throw new HttpError(401, "无效或已停用的成员凭证");
  return row;
}

export async function getRechargeGroupId(store, token) {
  const member = await memberContext(store, token);
  if (!member.eligible) throw new HttpError(403, "当前成员暂不能在线预存");
  return member.group_id;
}

function orderView(row, nowMs) {
  if (!row) return null;
  return {
    orderId: row.order_id, code: row.order_id.slice(-8).toUpperCase(),
    mode: "alipay", amountFen: row.amount_fen,
    status: row.status === "created" && row.expires_at <= iso(nowMs) ? "expired" : row.status,
    createdAt: row.created_at, expiresAt: row.expires_at, updatedAt: row.updated_at,
  };
}

export async function getMemberRecharge(store, token, resolver) {
  const member = await memberContext(store, token);
  const groupId = member.group_id;
  const merchant = member.eligible && await merchantFor(groupId, resolver);
  if (!merchant) return { ok: true, mode: "off", groupId, order: null };
  // 商户切换后不再向客户端展示上个收款人的二维码。
  const row = await store.db.first(
    `SELECT * FROM recharge_orders WHERE group_id=? AND member_id=? AND app_id=? AND seller_id=?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`, [groupId, member.id, merchant.appId, merchant.sellerId]);
  return { ok: true, mode: "alipay", groupId, order: orderView(row, store.nowFn()) };
}

export async function getAdminRecharge(store, groupId, resolver) {
  const group = await store.assertGroupExists(groupId);
  const enabled = group.status === "active" && (await store.getSettings(group.id)).ledger_mode === "prepaid"
    && await merchantFor(group.id, resolver);
  const rows = await store.db.all(
    `SELECT o.*, m.name AS member_name FROM recharge_orders o
       LEFT JOIN members m ON m.id=o.member_id AND m.group_id=o.group_id
      WHERE o.group_id=? ORDER BY o.updated_at DESC, o.rowid DESC LIMIT 50`, [group.id]);
  return {
    ok: true, mode: enabled ? "alipay" : "off",
    orders: rows.map(row => ({
      ...orderView(row, store.nowFn()), memberId: row.member_id, memberName: row.member_name || "已归档成员",
    })),
  };
}

export async function createRecharge(store, token, input, resolver) {
  const amountFen = input?.amountFen;
  validateAmount(amountFen);
  const member = await memberContext(store, token);
  const groupId = member.group_id;
  const merchant = member.eligible && await merchantFor(groupId, resolver);
  if (!merchant) throw new HttpError(403, "当前成员暂不能在线预存");
  const orderId = "R" + globalThis.crypto.randomUUID().replaceAll("-", "");
  const nowMs = store.nowFn();
  const now = iso(nowMs);
  // 同一个人只保留一笔未过期的付款单。同金额重试复用，其他金额不替换原单。
  await store.db.batch([
    {
      sql: `UPDATE recharge_orders SET status='expired', qr_code='', updated_at=?
             WHERE group_id=? AND member_id=? AND status='created' AND expires_at<=?`,
      params: [now, groupId, member.id, now],
    },
    {
      sql: `INSERT INTO recharge_orders
             (order_id,group_id,member_id,amount_fen,app_id,seller_id,status,created_at,expires_at,updated_at)
           SELECT ?,m.group_id,m.id,?,?,?,'created',?,?,?
             FROM members m JOIN groups g ON g.id=m.group_id
            WHERE m.id=? AND m.group_id=? AND m.member_token=? AND ${ELIGIBLE}
           ON CONFLICT(group_id,member_id) WHERE status='created' DO NOTHING`,
      params: [orderId, amountFen, merchant.appId, merchant.sellerId, now, iso(nowMs + TTL_MS), now,
        member.id, groupId, token],
    },
  ]);
  // 开单期间可能发生换绑、暂停或变更计费模式。不能因原本就有一笔未付款单而跳过复核。
  const row = await store.db.first(
    `SELECT o.* FROM recharge_orders o JOIN members m ON m.id=o.member_id AND m.group_id=o.group_id
        JOIN groups g ON g.id=m.group_id
      WHERE o.group_id=? AND o.member_id=? AND o.status='created' AND m.member_token=? AND ${ELIGIBLE}`,
    [groupId, member.id, token]);
  if (!row) throw new HttpError(409, "成员或订单状态已变化，请重新同步");
  if (row.app_id !== merchant.appId || row.seller_id !== merchant.sellerId) {
    throw new HttpError(409, "收款设置已变化，请等原订单到期后再试");
  }
  if (row.amount_fen !== amountFen) throw new HttpError(409, "已有待付款订单，请先完成付款或等待原订单到期");
  return { ok: true, mode: "alipay", groupId, order: orderView(row, store.nowFn()) };
}

// 仅供可信的支付宝适配层调用。此对象含商户标识，不可直接作为成员接口响应。
export async function getAlipayRecharge(store, orderId) {
  if (!validId(orderId)) return null;
  const row = await store.db.first("SELECT * FROM recharge_orders WHERE order_id=?", [orderId]);
  if (!row) return null;
  const order = orderView(row, store.nowFn());
  return {
    ...order, groupId: row.group_id, appId: row.app_id, sellerId: row.seller_id,
    qrCode: order.status === "created" ? row.qr_code : "",
  };
}

export async function saveAlipayQrCode(store, orderId, qrCode) {
  if (!validId(orderId) || typeof qrCode !== "string" || qrCode.length > 512 ||
      !/^https:\/\/qr\.alipay\.com\/[^\s\\\u0000-\u001f\u007f]+$/.test(qrCode)) {
    throw new HttpError(400, "支付宝付款码无效");
  }
  const now = iso(store.nowFn());
  await store.db.run(
    `UPDATE recharge_orders SET qr_code=?,updated_at=?
       WHERE order_id=? AND qr_code='' AND status='created' AND expires_at>?`,
    [qrCode, now, orderId, now]);
  const order = await getAlipayRecharge(store, orderId);
  if (!order?.qrCode) throw new HttpError(409, "付款单已结束，请刷新余额");
  return order.qrCode;
}

// 仅在适配层已验证支付成功的签名后调用。延迟回调按原订单入账，不受后来换绑、归档或新订单影响。
export async function creditAlipayRecharge(store, verified) {
  const { orderId, amountFen, appId, sellerId, tradeNo } = verified || {};
  validateAmount(amountFen);
  if (!validId(orderId) || !merchantId(appId) || !merchantId(sellerId) ||
      typeof tradeNo !== "string" || !/^\d{10,64}$/.test(tradeNo)) {
    throw new HttpError(400, "交易信息不完整");
  }
  const now = iso(store.nowFn());
  const txId = "tx_recharge_" + orderId;
  // 同批写入订单、余额、流水。每次尝试使用独立标识，只有完成状态切换的请求能更新余额。
  // 同一支付宝交易绑定其他订单时由 UNIQUE(trade_no) 回滚，不允许跳过插入后再加款。
  const attempt = globalThis.crypto.randomUUID();
  try {
    await store.db.batch([
      {
        sql: `UPDATE recharge_orders SET status='credited', trade_no=?, credit_attempt=?, qr_code='', updated_at=?
              WHERE order_id=? AND amount_fen=? AND app_id=? AND seller_id=?
                AND status IN ('created','expired')
                AND EXISTS (SELECT 1 FROM members m WHERE m.id=recharge_orders.member_id
                             AND m.group_id=recharge_orders.group_id)`,
        params: [tradeNo, attempt, now, orderId, amountFen, appId, sellerId],
      },
      {
        sql: `UPDATE members
                SET balance_fen=CASE WHEN balance_fen<=? THEN balance_fen+? END, updated_at=?
              WHERE (group_id,id) IN (SELECT group_id,member_id FROM recharge_orders WHERE order_id=? AND credit_attempt=?)`,
        params: [Number.MAX_SAFE_INTEGER - amountFen, amountFen, now, orderId, attempt],
      },
      {
        sql: `INSERT INTO transactions(id,group_id,member_id,kind,amount_fen,balance_after_fen,note,created_at)
              SELECT ?,o.group_id,o.member_id,'topup',o.amount_fen,m.balance_fen,?,?
                FROM recharge_orders o JOIN members m ON m.id=o.member_id AND m.group_id=o.group_id
               WHERE o.order_id=? AND o.credit_attempt=?`,
        params: [txId, "支付宝预存 · " + orderId.slice(-8).toUpperCase(), now, orderId, attempt],
      },
    ]);
  } catch (error) {
    if (/UNIQUE constraint failed: recharge_orders\.trade_no/.test(String(error?.message))) {
      throw new HttpError(409, "该笔交易已用于其他订单");
    }
    throw error;
  }
  const credited = await store.db.first(
    `SELECT * FROM recharge_orders WHERE order_id=? AND status='credited' AND amount_fen=?
      AND app_id=? AND seller_id=? AND trade_no=?`, [orderId, amountFen, appId, sellerId, tradeNo]);
  if (!credited) throw new HttpError(409, "付款信息与原订单不符，未入账");
  return { ok: true, order: orderView(credited, store.nowFn()), duplicate: credited.credit_attempt !== attempt };
}
