/**
 * 发布构建前运行 node scripts/build_integrity.mjs 更新当前版本的服务端基准，保留旧版基准。
 * 持续集成用 --check 只读核对，避免客户端修改后误用旧清单。禁止在成员安装目录生成。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { CLIENT_VERSION, collectPluginIntegrity } from "../member-plugin/sidecars/ledger/collector.mjs";
import { PROGRAM_DIGESTS } from "../shared/plugin-digests.mjs";

const target = new URL("../shared/plugin-digests.mjs", import.meta.url);
const sourceVersion = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8")).version;
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(CLIENT_VERSION) ||
    sourceVersion("../package.json") !== CLIENT_VERSION ||
    sourceVersion("../member-plugin/plugin.json") !== CLIENT_VERSION) {
  throw new Error("请核对插件、采集器和仓库的版本号");
}

const hashes = collectPluginIntegrity();
if (Object.keys(hashes).length !== 6 || Object.values(hashes).some(h => !/^[a-f0-9]{64}$/.test(h))) {
  throw new Error("未能读取全部插件程序文件，拒绝生成不完整基准");
}
const manifest = { ...PROGRAM_DIGESTS, [CLIENT_VERSION]: hashes };
const source = "// 由 node scripts/build_integrity.mjs 基于发布源码生成。\n" +
  "export const PROGRAM_DIGESTS = " + JSON.stringify(manifest, null, 2) + ";\n";
if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8").replace(/\r\n/g, "\n") !== source) {
    throw new Error("客户端与服务端校验基准不一致。核实源码后运行 node scripts/build_integrity.mjs 并重新测试");
  }
  console.log("PASS  插件程序校验清单 " + CLIENT_VERSION);
} else {
  writeFileSync(target, source, "utf8");
  console.log("已生成 v" + CLIENT_VERSION + " 程序校验清单，共 " + Object.keys(hashes).length + " 个文件");
}
