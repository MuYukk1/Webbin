// Keep the distributable standalone. No remote code is fetched when opening the panel.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = (await readFile(new URL("../userscript/src/entry/panel.js", import.meta.url), "utf8")).replace(/\r\n/g,"\n");
const version = source.match(/^\/\/\s+@version\s+([\d.]+)\s*$/m)?.[1];
if (!version || !source.includes('"__WEBBIN_VERSION__"')) throw Error("无法生成脚本版本回退值");
const marker = "/* WEBBIN_RUNTIME */";
if (source.split(marker).length !== 2) throw Error("缺少唯一的运行时入口");
const result = await build({
  absWorkingDir:root, entryPoints:["userscript/src/entry/runtime.js"], write:false, bundle:true,
  charset:"utf8", platform:"browser", target:"es2022", format:"iife", globalName:"WebbinRuntime",
  plugins:[{
    name:"portable-panel-css",
    setup(builder) {
      builder.onLoad({filter:/\.css$/}, async ({path}) => ({
        loader:"text", contents:(await readFile(path,"utf8")).replace(/\r\n/g,"\n"),
      }));
    },
  }],
});
const output = source.replace('"__WEBBIN_VERSION__"', JSON.stringify(version)).replace(marker, () => result.outputFiles[0].text + "\n    return WebbinRuntime;");
const file = new URL("../userscript/webbin.user.js", import.meta.url);
if (process.argv.includes("--check")) {
  if ((await readFile(file,"utf8")).replace(/\r\n/g,"\n") !== output) throw Error("请运行 npm run script:build 并提交安装文件。");
} else {
  await writeFile(file, output);
}
console.log("Webbin userscript " + Buffer.byteLength(output) + " bytes");
