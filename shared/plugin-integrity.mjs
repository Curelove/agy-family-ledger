// 只接受受信任构建记录中的版本与文件名。客户端自检无法保证客户端诚实，结果仅用于提醒组长复核。
import { PROGRAM_DIGESTS } from "./plugin-digests.mjs";

const severity = { ok: 0, unverified: 1, unreadable: 2, missing: 3, mismatch: 4 };
const reason = {
  ok: "本次上报的程序摘要与发布包一致",
  unverified: "此版本没有可用的校验基准",
  unreadable: "插件程序文件缺失或不可读",
  missing: "插件没有提交完整的校验报告",
  mismatch: "插件程序文件与同版本发布包不一致",
};
const result = (status, checkedAt, files = []) => ({ status, reason: reason[status], files, checkedAt });

export function checkPluginIntegrity(version, report, nowIso) {
  const ver = String(version || "").trim().replace(/^v/, "");
  if (!Object.hasOwn(PROGRAM_DIGESTS, ver)) return result("unverified", null);
  const expected = PROGRAM_DIGESTS[ver];
  const errors = { mismatch: [], missing: [], unreadable: [] };
  const validReport = report && typeof report === "object" && !Array.isArray(report);
  for (const [name, expectedDigest] of Object.entries(expected)) {
    const value = validReport && Object.hasOwn(report, name) ? report[name] : null;
    if (value === "unreadable") errors.unreadable.push(name);
    else if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) errors.missing.push(name);
    else if (value !== expectedDigest) errors.mismatch.push(name);
  }
  // 在线升级后旧进程可能尚未重启。全部文件匹配另一个可信版本时提示复查，不误报为改动。
  if (errors.mismatch.length && Object.values(PROGRAM_DIGESTS).some(other =>
    other !== expected && Object.keys(expected).every(name => other[name] && report[name] === other[name]))) {
    return { ...result("unverified", nowIso), reason: "磁盘版本与运行版本不同，请重启后复查" };
  }
  for (const [status, files] of Object.entries(errors)) {
    if (files.length) return result(status, nowIso, files);
  }
  return result("ok", nowIso);
}

// 多台在线设备中优先显示最需要核对的一台。全部离线时保留最近一次上报，不把离线判为异常。
export function summarizePluginIntegrity(devices) {
  const active = devices.filter(device => device.online);
  const candidates = active.length ? active : devices.slice(0, 1);
  let worst = null;
  for (const device of candidates) {
    const check = device.integrity || result("unverified", null);
    if (!worst || severity[check.status] > severity[worst.status]) worst = check;
  }
  return worst || { ...result("unverified", null), reason: "暂无可校验的设备报告" };
}

export function pluginIntegrityAlert(integrity, member, nowMs) {
  if (severity[integrity.status] < severity.unverified + 1) return null;
  const mismatch = integrity.status === "mismatch";
  return {
    groupId: member.group_id, memberId: member.id,
    kind: "plugin_integrity",
    severity: mismatch ? "critical" : "warning",
    title: "「" + member.name + "」" + integrity.reason,
    detail: "涉及 " + integrity.files.join("、") + "。请先核对安装包和更新状态，重启或从正式版重装后再次同步。该提示不能证明成员故意修改，系统不会自动移除成员。",
    nowMs,
    // 复用现有原子去重。同一成员同类异常每天至多提醒一次，不由设备数量或上报频率决定。
    cycleKey: integrity.status + ":" + new Date(nowMs).toISOString().slice(0, 10),
  };
}
