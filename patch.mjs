#!/usr/bin/env node
/**
 * Builds ~/.stepcode/ui-mod/public from the installed StepCode web client and
 * patches the minified entry bundle to bridge `notice` -> built-in browser.
 *
 * Run after every StepCode upgrade:
 *   node patch.mjs
 *
 * Override the install directory with STEPCODE_INSTALL_DIR if needed.
 */
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const home = homedir();
const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
const installDir =
	process.env.STEPCODE_INSTALL_DIR?.trim() || join(localAppData, "Programs", "StepCode");
const sourcePublic = join(
	installDir,
	"resources",
	"server",
	"node_modules",
	"@step-harness",
	"web",
	"dist",
	"public",
);
const modDir = join(home, ".stepcode", "ui-mod");
const targetPublic = join(modDir, "public");
const extensionDir = join(home, ".stepcode", "agent", "extensions", "open-browser");
const panelExtensionDir = join(home, ".stepcode", "agent", "extensions", "panel");

const MARKER = "__stepcode_open_browser__:";
const NOTICE_GUARD =
	"addEventListener(`notice`,e=>{if(SS!==t)return;let n=JSON.parse(e.data);if(typeof n.text!=`string`||!n.text)return;";
const NOTICE_INJECT =
	'if(n.text.startsWith("' +
	MARKER +
	'")){let u=n.text.slice(' +
	MARKER.length +
	');if(u.startsWith("http://")||u.startsWith("https://"))qA(u);return}';
const TF_ANCHOR = "var TF=[{name:`goal`,description:`goalCommandDesc`},";
const TF_REPLACE =
	"var TF=[{name:`browser`,description:`browserCommandDesc`},{name:`goal`,description:`goalCommandDesc`},";
const ZH_ANCHOR = "goalCommandDesc:`显示或设置当前会话目标`";
const ZH_REPLACE = "browserCommandDesc:`在桌面内置浏览器中打开网址`," + ZH_ANCHOR;
const EN_ANCHOR = "goalCommandDesc:`Show or set the current session goal`";
const EN_REPLACE = "browserCommandDesc:`Open a URL in the desktop browser panel`," + EN_ANCHOR;
const ZH_PANEL_ANCHOR = "panelFiles:`文件`,panelRecommended:`推荐`,";
const ZH_PANEL_REPLACE = "panelFiles:`文件`,panelRecommended:`推荐`,panelCommand:`任务看板`,";
const EN_PANEL_ANCHOR = "panelFiles:`Files`,panelRecommended:`Recommended`,";
const EN_PANEL_REPLACE = "panelFiles:`Files`,panelRecommended:`Recommended`,panelCommand:`Task Board`,";
const PANEL_META_ANCHOR = "browser:{icon:`panelBrowser`,label:`browserTitle`},";
const PANEL_META_REPLACE =
	"browser:{icon:`panelBrowser`,label:`browserTitle`},panel:{icon:`panelRight`,label:`panelCommand`},";
const RECOMMENDED_ANCHOR = "mce=[`terminal`,`changes`,`files`,`browser`];";
const RECOMMENDED_REPLACE = "mce=[`terminal`,`changes`,`files`,`browser`,`panel`];";
const PANEL_CLICK_ANCHOR =
	"i=e=>{let t=OT(U());if(t?.kind!==`start`)return;let n={replaceStart:t};e===`browser`?rj(``,n):e===`terminal`?lB(n):IT(e,n)}";
const PANEL_CLICK_REPLACE =
	"i=e=>{if(e===`panel`){void(async()=>{try{let r=U(),o=DR(r),a=await BC(`/panel`),s=o?`steer`:`messages`;await Y(`/api/v1/sessions/${a.id}/${s}`,{method:`POST`,body:JSON.stringify({text:`/panel`,attachments:[],files:[]})})}catch(e){Q(Z(e))}})();return}let t=OT(U());if(t?.kind!==`start`)return;let n={replaceStart:t};e===`browser`?rj(``,n):e===`terminal`?lB(n):IT(e,n)}";
const PANEL_BADGE_ANCHOR =
	"(0,L.jsx)(`span`,{className:`right-panel-start-label`,children:n(e)}),t?(0,L.jsx)(Re,{bare:!0,className:`right-panel-start-key`,children:I(t)}):null";
const PANEL_BADGE_REPLACE =
	"(0,L.jsx)(`span`,{className:`right-panel-start-label`,children:n(e)}),e===`panel`?(0,L.jsx)(`span`,{style:{fontSize:10,fontWeight:700,letterSpacing:`0.06em`,padding:`2px 6px`,borderRadius:999,background:`#f59e0b`,color:`#111`,flex:`none`},children:`TEST`}):null,t?(0,L.jsx)(Re,{bare:!0,className:`right-panel-start-key`,children:I(t)}):null";
const BROWSER_STYLE = `\t\t<style id="stepcode-ui-mod-style">
\t\t\t/* Hide the embedded browser toolbar (address bar + navigation buttons). */
\t\t\t.browser-navigation { display: none !important; }
\t\t</style>`;
const BROWSER_STYLE_ANCHOR = "\t</head>";

function fail(message) {
	console.error(`patch failed: ${message}`);
	process.exit(1);
}

function replaceOnce(content, search, replace, label) {
	const count = content.split(search).length - 1;
	if (count !== 1) {
		fail(`${label}: expected 1 anchor, found ${count}. The StepCode client bundle changed; update patch.mjs.`);
	}
	return content.replace(search, () => replace);
}

function patchEntryBundle(assetsDir, entryName) {
	const entryPath = join(assetsDir, entryName);
	let source = readFileSync(entryPath, "utf8");

	source = replaceOnce(
		source,
		NOTICE_GUARD,
		NOTICE_GUARD + NOTICE_INJECT,
		"notice listener",
	);
	source = replaceOnce(source, TF_ANCHOR, TF_REPLACE, "built-in command list");
	source = replaceOnce(source, ZH_ANCHOR, ZH_REPLACE, "zh description");
	source = replaceOnce(source, EN_ANCHOR, EN_REPLACE, "en description");
	source = replaceOnce(source, ZH_PANEL_ANCHOR, ZH_PANEL_REPLACE, "zh panel label");
	source = replaceOnce(source, EN_PANEL_ANCHOR, EN_PANEL_REPLACE, "en panel label");
	source = replaceOnce(source, PANEL_META_ANCHOR, PANEL_META_REPLACE, "panel panel meta");
	source = replaceOnce(source, RECOMMENDED_ANCHOR, RECOMMENDED_REPLACE, "recommended panel list");
	source = replaceOnce(source, PANEL_CLICK_ANCHOR, PANEL_CLICK_REPLACE, "panel menu click");
	source = replaceOnce(source, PANEL_BADGE_ANCHOR, PANEL_BADGE_REPLACE, "panel TEST badge");

	const newEntryName = entryName.replace(/\.js$/, "") + ".openbrowser.js";
	const newEntryPath = join(assetsDir, newEntryName);
	writeFileSync(entryPath, source, "utf8");
	renameSync(entryPath, newEntryPath);
	return newEntryName;
}

function rewriteReferences(root, assetsDir, oldName, newName) {
	let updated = 0;
	const oldRel = `./${oldName}`;
	const oldAbs = `/assets/${oldName}`;
	const newRel = `./${newName}`;
	const newAbs = `/assets/${newName}`;

	for (const name of readdirSync(assetsDir)) {
		if (!name.endsWith(".js")) continue;
		const file = join(assetsDir, name);
		const before = readFileSync(file, "utf8");
		const after = before.replaceAll(oldRel, newRel).replaceAll(oldAbs, newAbs);
		if (after !== before) {
			writeFileSync(file, after, "utf8");
			updated += 1;
		}
	}

	const htmlPath = join(root, "index.html");
	const html = readFileSync(htmlPath, "utf8");
	const nextHtml = html.replaceAll(oldAbs, newAbs);
	if (nextHtml === html) fail("index.html: entry script reference not found");
	writeFileSync(htmlPath, nextHtml, "utf8");

	return updated;
}

if (!existsSync(sourcePublic)) {
	fail(`installed web client not found at ${sourcePublic}`);
}
if (!existsSync(join(here, "extension", "index.ts"))) {
	fail("extension/index.ts is missing next to patch.mjs");
}
if (
	!existsSync(join(here, "panel", "index.ts")) ||
	!existsSync(join(here, "panel", "panel.html")) ||
	!existsSync(join(here, "panel", "board.mjs")) ||
	!existsSync(join(here, "panel", "sessions.mjs")) ||
	!existsSync(join(here, "panel", "acp-client.mjs")) ||
	!existsSync(join(here, "panel", "worker.mjs"))
) {
	fail("panel files are missing next to patch.mjs");
}
if (!existsSync(join(here, "launch-stepcode.cmd"))) {
	fail("launch-stepcode.cmd is missing next to patch.mjs");
}

rmSync(targetPublic, { recursive: true, force: true });
mkdirSync(modDir, { recursive: true });
cpSync(sourcePublic, targetPublic, { recursive: true });
console.log(`copied client: ${sourcePublic} -> ${targetPublic}`);

const assetsDir = join(targetPublic, "assets");
const html = readFileSync(join(targetPublic, "index.html"), "utf8");
const match = /src="\/assets\/(index-[^"]+\.js)"/.exec(html);
if (!match) fail("could not find entry bundle in index.html");

const newEntryName = patchEntryBundle(assetsDir, match[1]);
const rewritten = rewriteReferences(targetPublic, assetsDir, match[1], newEntryName);
const htmlPath = join(targetPublic, "index.html");
const patchedHtml = replaceOnce(
	readFileSync(htmlPath, "utf8"),
	BROWSER_STYLE_ANCHOR,
	`${BROWSER_STYLE}\n${BROWSER_STYLE_ANCHOR}`,
	"index.html head",
);
writeFileSync(htmlPath, patchedHtml, "utf8");
console.log(`patched entry: ${match[1]} -> ${newEntryName}`);
console.log(`rewrote references in ${rewritten} chunk file(s) + index.html`);
console.log("injected browser address-bar hide style into index.html");

mkdirSync(extensionDir, { recursive: true });
cpSync(join(here, "extension", "index.ts"), join(extensionDir, "index.ts"));
console.log(`installed extension: ${join(extensionDir, "index.ts")}`);

mkdirSync(panelExtensionDir, { recursive: true });
for (const file of ["index.ts", "panel.html", "board.mjs", "sessions.mjs", "acp-client.mjs", "worker.mjs"]) {
	cpSync(join(here, "panel", file), join(panelExtensionDir, file));
}
console.log(`installed panel extension: ${panelExtensionDir}`);

cpSync(join(here, "launch-stepcode.cmd"), join(modDir, "launch-stepcode.cmd"));
console.log(`installed launcher: ${join(modDir, "launch-stepcode.cmd")}`);

console.log("\nDone. Fully quit StepCode, then start it with:");
console.log(`  ${join(modDir, "launch-stepcode.cmd")}`);
