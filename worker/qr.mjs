import { encode } from "./vendor/uqr.mjs";

// 上游负责核验支付宝签名和收款域名。保留原始内容，避免改写转义字符和查询参数。
// 只传回黑白点阵。绘制时，客户端在四边各补 4 个模块的白边。
const MAX_URL_BYTES = 512;

export function qrRows(httpsUrl) {
  if (typeof httpsUrl !== "string" || httpsUrl.length > MAX_URL_BYTES ||
      !/^https:\/\/[^/\\?#]/i.test(httpsUrl) || /[\s\\\x00-\x1F\x7F]/u.test(httpsUrl)) {
    throw new TypeError("订单二维码地址无效");
  }
  let url;
  try { url = new URL(httpsUrl); } catch { throw new TypeError("订单二维码地址无效"); }
  if (url.username || url.password || new TextEncoder().encode(httpsUrl).length > MAX_URL_BYTES) {
    throw new TypeError("订单二维码地址无效");
  }
  // 固定掩码，避免每次对八种图案逐一评分，降低 Worker 单次计算开销。
  const { data } = encode(httpsUrl, { ecc: "M", border: 0, maskPattern: 1 });
  return data.map(row => row.map(bit => bit ? "1" : "0").join(""));
}
