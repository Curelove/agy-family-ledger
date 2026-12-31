// 单个普通成员的 Gemini 首周总价。界点与分摊精度保持一致，按千分之一百分点计算。
const toUnits = pct => Math.round(pct * 1000);
const yuan = fen => "¥" + (fen / 100).toFixed(2);

export function makeTemporaryPricing(raw) {
  if (raw == null) return null;
  const { lowerPct, upperPct, lowFen, midFen, highFen } = raw;
  if (![lowerPct, upperPct].every(p => Number.isFinite(p) && p > 0 && p < 100 && toUnits(p) / 1000 === p)
      || lowerPct >= upperPct) {
    throw new Error("临时价的两个分界点须在 0% 与 100% 之间，依次递增，最多保留三位小数");
  }
  if (![lowFen, midFen, highFen].every(f => Number.isSafeInteger(f) && f >= 0 && f <= 10_000_000)
      || lowFen > midFen || midFen > highFen) {
    throw new Error("临时价的三档总价须依次持平或递增，金额应为 0 至 100000 元，最多保留两位小数");
  }
  // 起算周期、累计使用量和已扣费用只从服务端产生。
  return { lowerPct, upperPct, lowFen, midFen, highFen,
    startedAtMs: 0, weekBucket: "", resetAtMs: null, usedPct: 0, chargedFen: 0 };
}

export function formatTemporaryPricing(p) {
  if (!p || p.status === "expired") return "";
  return `入组当周 Gemini 累计分摊总价，未使用不收费，低于 ${p.lowerPct}% 收 ${yuan(p.lowFen)}，` +
    `${p.lowerPct}% 至 ${p.upperPct}%（含两端）收 ${yuan(p.midFen)}，超过 ${p.upperPct}% 收 ${yuan(p.highFen)}。跨档只补差，周额度重置后恢复组价。`;
}

// 首次入组就固定结束时间，未使用也会到期。待入组、未观测到有效周期时不绑定到过期水位。
export function bindTemporaryPricing(plan, wm, nowMs) {
  if (!plan || plan.weekBucket) return plan;
  const startedAtMs = plan.startedAtMs || nowMs;
  if (!wm?.weekBucket || !(wm.resetAtMs > startedAtMs) || wm.cycleStartedAtMs > startedAtMs) {
    return { ...plan, startedAtMs };
  }
  return { ...plan, startedAtMs, weekBucket: wm.weekBucket, resetAtMs: wm.resetAtMs };
}

function sameCycle(plan, wm) {
  if (!plan.weekBucket || !wm?.weekBucket) return true;
  // 与账本周水位的同周期回算容差一致，跨 UTC 日期的小幅抖动也保留原档。
  if (plan.resetAtMs && wm.resetAtMs) return Math.abs(plan.resetAtMs - wm.resetAtMs) <= 3600_000;
  return plan.weekBucket === wm.weekBucket;
}

function resolvePlan(json, wm, atMs) {
  const plan = JSON.parse(json);
  if (!plan.startedAtMs) return { ...plan, status: "pending" };
  const bound = bindTemporaryPricing(plan, wm, plan.startedAtMs);
  const deadline = bound.resetAtMs || bound.startedAtMs + 7 * 86400_000;
  // 首次入组时服务端可能还没有周水位。下一次有效水位已进入新周期时，不能把首周价顺延。
  const expired = atMs >= deadline || !sameCycle(bound, wm) ||
    (!bound.weekBucket && wm?.cycleStartedAtMs > bound.startedAtMs);
  return { ...bound, status: expired ? "expired" : bound.weekBucket ? "active" : "pending" };
}

export function viewTemporaryPricing(json, wm, nowMs) {
  return json ? resolvePlan(json, wm, nowMs) : null;
}

export function settleTemporaryPricing(json, wm, pct, capturedAtMs) {
  if (!json) return null;
  const { status, ...plan } = resolvePlan(json, wm, capturedAtMs);
  // 决定归属按被接受的实际周水位，非网络到达时刻。跨周后即使新水位迟到也不会重开本档。
  if (status === "expired" || !plan.startedAtMs) return null;
  const used = toUnits(plan.usedPct) + toUnits(pct);
  const target = used <= 0 ? 0 : used < toUnits(plan.lowerPct) ? plan.lowFen
    : used <= toUnits(plan.upperPct) ? plan.midFen : plan.highFen;
  const chargeFen = target - plan.chargedFen;
  if (chargeFen < 0) throw new Error("临时价累计金额异常，请核对历史账单");
  // 若入组时只收到上周期的过期读数，先累计本次已归属用量，勿把过期时间写成本人的截止时间。
  const next = { ...plan, usedPct: used / 1000, chargedFen: target };
  return { json: JSON.stringify(next), chargeFen,
    note: `[临时总价] Gemini 累计 ${next.usedPct}% · 档位总价 ${yuan(target)} · 本次扣 ${yuan(chargeFen)}` };
}
