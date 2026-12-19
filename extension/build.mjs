import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { zipSync } from "fflate";

const dir = fileURLToPath(new URL(".", import.meta.url));
const src = (path) => new URL(path, import.meta.url);
const source = await readFile(src("../userscript/src/entry/panel.js"), "utf8");
const manifest = JSON.parse(await readFile(src("manifest.json"), "utf8"));
const version = source.match(/^\/\/\s+@version\s+([\d.]+)\s*$/m)?.[1];
const marker = "// ==/UserScript==";
if (!version || !source.includes(marker)) throw new Error("无法读取 Webbin 脚本的版本或入口。");
manifest.version = version;
// 固定解压版扩展 ID（iclanphficcnfldmdhoblofjbccgmbeo），跨目录覆盖或换路径加载不丢配置与 IndexedDB；
// 传 --store 构建商店提交包时自动省略 key 字段。
const UNPACKED_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuj7xY3KoVk02w3TwIpsq4FqkMX9fypNSzTfOilw/PLvLq34EtDoz0oXaeKDg5f9tc9K4xiDpBJL88QIg+aq6S073jWp+iMvXoO20m4m2Z70BuWWqrhQfW0TNYok3sN9ZCDrPx1sEF0WXN3WK1I4wrK1RuQZGBHOnP6ANUunLlRJSJ4SsiiQOXmIKcWb/7wEsHthmBfebe3fM23/PcplLrRqsB0A4CsFfSKN3gC9m+kNjFzfL/vsbPqOw7hz5U1RfP0kep9oHFavJDk/1hlnqgA6qCKp6pq5wqMrdUMK7Je+T/QTuwm8Q0aaWm0XmZS6q+pae2OhUWE6oSrCIJ96R7QIDAQAB";
if (!process.argv.includes("--store")) {
  manifest.key = UNPACKED_PUBLIC_KEY;
}
const body = source.slice(source.indexOf(marker) + marker.length)
  .replace('"__WEBBIN_VERSION__"', JSON.stringify(version))
  .replace("/* WEBBIN_RUNTIME */", "return { createStoragePanel, createBiliCapture };");

const options = { bundle: true, format: "iife", platform: "browser", target: "chrome116", write: false, absWorkingDir: dir };
const content = await build({ ...options, loader: { ".css": "text" }, stdin: {
  resolveDir: dir,
  contents: `import { mountLocalUi } from './src/content.js';
import { createStoragePanel } from '../userscript/src/ui/storage-panel.js';
import { createBiliCapture } from '../userscript/src/capture/bilibili.js';
mountLocalUi(({ Readability, WEBBIN_LOCAL, GM_info, GM_getValue, GM_setValue, GM_deleteValue, GM_registerMenuCommand, GM_addStyle, GM_xmlhttpRequest }) => {
${body}
}).catch(console.error);`,
} });

const files = {
  "manifest.json": Buffer.from(JSON.stringify(manifest, null, 2) + "\n"),
  "content.js": content.outputFiles[0].contents,
  "offscreen.html": Buffer.from('<!doctype html><html><head><meta charset="utf-8"><title>Webbin Local</title></head><body><script src="offscreen.js"></script></body></html>'),
  "icon.png": await readFile(src("../assets/webbin_icon_coral.png")),
  "settings.html": await readFile(src("settings.html")),
  "settings.css": await readFile(src("settings.css")),
  "Readability-LICENSE.md": await readFile(src("node_modules/@mozilla/readability/LICENSE.md")),
};
for (const entry of ["background", "offscreen", "local-service", "settings"]) {
  const result = await build({ ...options, entryPoints: [`src/${entry}.js`], plugins: [{
    name: "omit-cloud-install-route",
    setup(builder) { builder.onLoad({ filter: /\.user\.js$/ }, () => ({ contents: "export default ''" })); },
  }] });
  files[`${entry}.js`] = result.outputFiles[0].contents;
}

await mkdir(src("dist/webbin-browser-extension/"), { recursive: true });
await Promise.all(Object.entries(files).map(([name, content]) => writeFile(src(`dist/webbin-browser-extension/${name}`), content)));
await writeFile(src(`dist/webbin-browser-extension-v${version}.zip`), zipSync(files));
console.log(`Built Webbin Browser Extension ${version} to extension/dist/webbin-browser-extension and webbin-browser-extension-v${version}.zip`);
