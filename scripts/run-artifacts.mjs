import fs from "fs";
import { execSync } from "child_process";

function execSyncWithEcho(command, options = {}) {
    console.log(`Executing command: ${command}`);
    execSync(command, options);
}

function installExtensionWithMessage(vsixPath) {
    try {
        execSyncWithEcho(`code --force --install-extension ${vsixPath}`);
    } catch (error) {
        console.error(`\nVS Code refused to reinstall the extension from ${vsixPath}.`);
        console.error("This can happen when the extension is still active or VS Code is blocking a reinstall.");
        console.error("Try restarting VS Code, then rerun `npm run run-extensions`.");
        process.exit(1);
    }
}

function uninstallExtensionIfInstalled(extensionId) {
    try {
        execSyncWithEcho(`code --force --uninstall-extension ${extensionId}`, { stdio: "inherit" });
    } catch (error) {
        console.warn(`Extension not installed or uninstall skipped: ${extensionId}`);
    }
}

if (!fs.existsSync("./dist")) {
    console.error("Artifacts directory does not exist: ./dist");
    console.error("Build the VSIX packages first with `npm run package`.");
    process.exit(1);
}

const distEntries = fs.existsSync("./dist") ? fs.readdirSync("./dist") : [];
const mainVsix = [...distEntries]
    .filter((name) => /^mcu-debug(?:-proxy)?-.*\.vsix$/i.test(name))
    .map((name) => ({ name, mtimeMs: fs.statSync(`./dist/${name}`).mtimeMs }))
    .filter((entry) => entry.name.startsWith("mcu-debug-") && !entry.name.startsWith("mcu-debug-proxy-"))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
const proxyVsix = [...distEntries]
    .filter((name) => /^mcu-debug(?:-proxy)?-.*\.vsix$/i.test(name))
    .map((name) => ({ name, mtimeMs: fs.statSync(`./dist/${name}`).mtimeMs }))
    .filter((entry) => entry.name.startsWith("mcu-debug-proxy-"))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];

if (!mainVsix || !proxyVsix) {
    console.error("No packaged VSIX artifacts were found in ./dist.");
    console.error("Build them with `npm run package` or `node scripts/package-extensions.sh`, then rerun this command.");
    process.exit(1);
}

console.log(`Installing latest artifacts: ${mainVsix.name} and ${proxyVsix.name}`);
for (const extensionId of ["mcu-debug.mcu-debug", "mcu-debug.mcu-debug-proxy"]) {
    uninstallExtensionIfInstalled(extensionId);
}
installExtensionWithMessage(`dist/${mainVsix.name}`);
installExtensionWithMessage(`dist/${proxyVsix.name}`);
const args = process.argv.slice(2);
execSyncWithEcho(`code ${args.join(" ")}`);
