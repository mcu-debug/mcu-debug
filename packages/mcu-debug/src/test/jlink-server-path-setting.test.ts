// Copyright (c) 2026 MCU-Debug Authors.
// SPDX-License-Identifier: Apache-2.0
//
// The J-Link path setting was once declared as `jlinkGDBServerPath` but looked up as `JLinkGDBServerPath`,
// so it was ignored. Pin the declared name to the one we look up, and the order in which names are tried.

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { McuDebugConfigurationProviderBase } from "../common/config-provider";
import { AdapterSettings, setHostAdapter } from "../common/host-adapter";

function resolveServerPath(settings: { [key: string]: string }): string | undefined {
    const adapterSettings = new AdapterSettings();
    for (const [key, value] of Object.entries(settings)) {
        adapterSettings.addSetting(key, value);
    }
    setHostAdapter({
        adapterSettings,
        getSetting: (section: string, key: string, defaultValue?: string) => adapterSettings.getSetting(section ? `${section}.${key}` : key) ?? defaultValue,
    } as any);
    const provider = new McuDebugConfigurationProviderBase() as any;
    return provider.resolveServerHostSettings({ servertype: "jlink", hostConfig: { pvtProxyPlatform: "linux" } }, undefined).serverpath;
}

test("package.json declares the J-Link path setting under the name we look up", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));
    const names = [pkg.contributes.configuration].flat().flatMap((c: any) => Object.keys(c.properties ?? {}));
    for (const suffix of ["", ".linux", ".osx", ".windows"]) {
        assert.ok(names.includes(`mcu-debug.JLinkGDBServerPath${suffix}`), suffix);
    }
});

test("J-Link path: mcu-debug, then its old lowercase name, then cortex-debug", () => {
    const current = { "mcu-debug.JLinkGDBServerPath": "/current" };
    const legacy = { "mcu-debug.jlinkGDBServerPath": "/legacy" };
    const cortex = { "cortex-debug.JLinkGDBServerPath": "/cortex" };
    assert.equal(resolveServerPath({ ...current, ...legacy, ...cortex }), "/current");
    assert.equal(resolveServerPath({ ...legacy, ...cortex }), "/legacy");
    assert.equal(resolveServerPath({ "mcu-debug.jlinkGDBServerPath.linux": "/legacy-linux", ...cortex }), "/legacy-linux");
    assert.equal(resolveServerPath(cortex), "/cortex");
    assert.equal(resolveServerPath({}), undefined);
});
