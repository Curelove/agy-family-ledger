import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { qrRows } from "../worker/qr.mjs";

// 在无图像依赖的 CI 中固定已通过 OpenCV 回读的样本，验证模块方向、边框和原文编码。
const sample = "https://qr.example.invalid/o/123?x=a%2Fb&ref=demo+test";
const matrix = qrRows(sample);
assert.equal(matrix.length, 33);
assert.equal(
  createHash("sha256").update(matrix.join("\n")).digest("hex"),
  "83471f0de08c7c4cd09a572b290b074b7a41f057b91dccccb064f4073b88cff0"
);
assert.notDeepEqual(qrRows(sample.replace("%2F", "/")), matrix);

for (const text of [sample, sample.padEnd(512, "A"), "https://qr.example.invalid/订单/专项测试"]) {
  const rows = qrRows(text);
  assert.ok(rows.length >= 21 && (rows.length - 21) % 4 === 0);
  assert.ok(rows.every(row => /^[01]+$/.test(row) && row.length === rows.length));
  assert.ok(rows[0].startsWith("1111111") && rows[0].endsWith("1111111"));
  assert.ok(rows.at(-1).startsWith("1111111"));
}
for (const invalid of [
  undefined, {}, "", "https://", "https://[", "http://qr.example.invalid/",
  "https://qr.example.invalid/with space", "https://qr.example.invalid/\n",
  "https://name@qr.example.invalid/", sample.padEnd(513, "A"), sample + "字".repeat(160),
]) {
  assert.throws(() => qrRows(invalid), TypeError);
}
console.log("PASS 订单二维码点阵、编码保真及链接边界");
