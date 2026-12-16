// Copyright (c) 2026 MCU-Debug Authors.
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { AgentCache, agentBinaryPath, collectInUseVersionsFromEndpoints, findNewestCachedAgent, pruneOldAgents, sanitizeVersionSegment, sha256Buffer, versionDirFromAgentPath } from "../agent-cache";

function makeTempDirs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcu-debug-agent-cache-test-"));
    const cacheDir = path.join(root, "agents");
    const proxyStateDir = path.join(root, "proxy");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(proxyStateDir, { recursive: true });
    return {
        root,
        cacheDir,
        proxyStateDir,
        cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
}

async function uploadBytes(cache: AgentCache, version: string, payload: Buffer, chunkSize: number, hooks?: Parameters<AgentCache["commitUpload"]>[1]) {
    const compressed = zlib.gzipSync(payload);
    const sha256 = sha256Buffer(payload);
    const { uploadId } = cache.beginUpload({
        version,
        sha256,
        encoding: "gzip",
        totalBytes: compressed.length,
    });
    let seq = 0;
    for (let offset = 0; offset < compressed.length; offset += chunkSize) {
        const slice = compressed.subarray(offset, offset + chunkSize);
        cache.appendChunk({
            uploadId,
            seq: seq++,
            dataBase64: slice.toString("base64"),
        });
    }
    return cache.commitUpload({ uploadId }, hooks);
}

test("sanitizeVersionSegment rejects traversal and unsafe characters", () => {
    assert.equal(sanitizeVersionSegment("0.2.2"), "0.2.2");
    assert.equal(sanitizeVersionSegment("0.2.2-rc1+build"), "0.2.2-rc1+build");
    for (const bad of ["", ".", "..", "../0.2.2", "0.2/2", "0.2\\2", "0.2 2", "a..b"]) {
        assert.throws(() => sanitizeVersionSegment(bad), /Invalid agent version/);
    }
});

test("chunked gzip upload writes executable, verifies sha256, and satisfies hasAgent", async () => {
    const tmp = makeTempDirs();
    try {
        const cache = new AgentCache(tmp.cacheDir, tmp.proxyStateDir, process.platform);
        const payload = Buffer.from("#!/bin/sh\necho hello-agent\n".repeat(200), "utf8");
        const sha256 = sha256Buffer(payload);

        assert.deepEqual(await cache.hasAgent({ version: "0.2.2", sha256 }), { present: false });

        const committed = await uploadBytes(cache, "0.2.2", payload, 128);
        assert.equal(committed.path, agentBinaryPath(tmp.cacheDir, "0.2.2", process.platform));
        assert.deepEqual(fs.readFileSync(committed.path), payload);

        if (process.platform !== "win32") {
            const mode = fs.statSync(committed.path).mode & 0o777;
            assert.equal(mode & 0o111, 0o111, "committed binary must be executable on POSIX");
        }

        assert.deepEqual(await cache.hasAgent({ version: "0.2.2", sha256 }), {
            present: true,
            path: committed.path,
        });
        assert.equal(cache.resolveAgentPath({ version: "0.2.2" }), committed.path);
    } finally {
        tmp.cleanup();
    }
});

test("corrupt sha256 and out-of-order chunks are rejected cleanly", async () => {
    const tmp = makeTempDirs();
    try {
        const cache = new AgentCache(tmp.cacheDir, tmp.proxyStateDir, process.platform);
        const payload = Buffer.from("binary-bytes", "utf8");
        const compressed = zlib.gzipSync(payload);
        const badHash = "0".repeat(64);

        const { uploadId } = cache.beginUpload({
            version: "0.2.2",
            sha256: badHash,
            encoding: "gzip",
            totalBytes: compressed.length,
        });
        assert.throws(() => cache.appendChunk({ uploadId, seq: 1, dataBase64: compressed.toString("base64") }), /Out-of-order/);
        cache.appendChunk({ uploadId, seq: 0, dataBase64: compressed.toString("base64") });
        await assert.rejects(() => cache.commitUpload({ uploadId }), /SHA-256 mismatch/);
        assert.equal(cache.resolveAgentPath({ version: "0.2.2" }), null);
    } finally {
        tmp.cleanup();
    }
});

test("same-version overwrite replaces the file at the exact same path", async () => {
    const tmp = makeTempDirs();
    try {
        const cache = new AgentCache(tmp.cacheDir, tmp.proxyStateDir, process.platform);
        const first = Buffer.from("build-1");
        const second = Buffer.from("build-2-rebuilt");

        const r1 = await uploadBytes(cache, "0.2.2", first, 64);
        const r2 = await uploadBytes(cache, "0.2.2", second, 64);
        assert.equal(r1.path, r2.path);
        assert.deepEqual(fs.readFileSync(r2.path), second);
        assert.deepEqual(await cache.hasAgent({ version: "0.2.2", sha256: sha256Buffer(first) }), { present: false });
        assert.deepEqual(await cache.hasAgent({ version: "0.2.2", sha256: sha256Buffer(second) }), { present: true, path: r2.path });
    } finally {
        tmp.cleanup();
    }
});

test("pruning never deletes versions in use via endpoint.json or status hook", async () => {
    const tmp = makeTempDirs();
    try {
        const cache = new AgentCache(tmp.cacheDir, tmp.proxyStateDir, process.platform);
        const baseSec = 1_700_000_000;
        const versions = ["0.2.0", "0.2.1", "0.2.2", "0.2.3", "0.2.4"];
        for (let i = 0; i < versions.length; i++) {
            const v = versions[i];
            const p = agentBinaryPath(tmp.cacheDir, v, process.platform);
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, `bin-${v}`);
            const t = new Date((baseSec + i * 60) * 1000);
            fs.utimesSync(p, t, t);
        }

        // Mark oldest (0.2.0) as live in endpoint.json using current process PID.
        const liveInstDir = path.join(tmp.proxyStateDir, "default");
        fs.mkdirSync(liveInstDir, { recursive: true });
        fs.writeFileSync(
            path.join(liveInstDir, "endpoint.json"),
            JSON.stringify({
                pid: process.pid,
                version: "0.2.0",
                exe: { path: agentBinaryPath(tmp.cacheDir, "0.2.0", process.platform) },
            }),
        );

        // Also place a stale dead-PID endpoint pointing to 0.2.2 — must NOT protect 0.2.2.
        const deadInstDir = path.join(tmp.proxyStateDir, "stale");
        fs.mkdirSync(deadInstDir, { recursive: true });
        fs.writeFileSync(
            path.join(deadInstDir, "endpoint.json"),
            JSON.stringify({
                pid: 99_999_999,
                version: "0.2.2",
                exe: { path: agentBinaryPath(tmp.cacheDir, "0.2.2", process.platform) },
            }),
        );

        const inUseFromEndpoints = collectInUseVersionsFromEndpoints(tmp.proxyStateDir, tmp.cacheDir, process.platform);
        assert.equal(inUseFromEndpoints.has("0.2.0"), true);
        assert.equal(inUseFromEndpoints.has("0.2.2"), false);

        // Commit 0.2.5 while 0.2.1 is reported live by the status hook, keeping 2 unprotected.
        await uploadBytes(cache, "0.2.5", Buffer.from("bin-0.2.5"), 64, {
            getProtectedVersions: async () => new Set(["0.2.1"]),
            keepUnprotected: 2,
        });

        // Protected: 0.2.0 (endpoint.json), 0.2.1 (status hook), 0.2.5 (just committed).
        // Newest 2 unprotected: 0.2.4, 0.2.3.
        // Only 0.2.2 should be pruned.
        for (const kept of ["0.2.0", "0.2.1", "0.2.3", "0.2.4", "0.2.5"]) {
            assert.equal(fs.existsSync(agentBinaryPath(tmp.cacheDir, kept, process.platform)), true, `expected ${kept} to be kept`);
        }
        assert.equal(fs.existsSync(path.join(tmp.cacheDir, "0.2.2")), false, "expected unused old 0.2.2 to be pruned");
    } finally {
        tmp.cleanup();
    }
});

test("findNewestCachedAgent picks most recent binary and ignores hidden dirs", () => {
    const tmp = makeTempDirs();
    try {
        assert.equal(findNewestCachedAgent(tmp.cacheDir, process.platform), null);

        const hidden = path.join(tmp.cacheDir, ".tmp", "mcu-debug-agent");
        fs.mkdirSync(path.dirname(hidden), { recursive: true });
        fs.writeFileSync(hidden, "ignore");

        const p1 = agentBinaryPath(tmp.cacheDir, "0.2.1", process.platform);
        const p2 = agentBinaryPath(tmp.cacheDir, "0.2.2", process.platform);
        fs.mkdirSync(path.dirname(p1), { recursive: true });
        fs.mkdirSync(path.dirname(p2), { recursive: true });
        fs.writeFileSync(p1, "old");
        fs.writeFileSync(p2, "new");
        fs.utimesSync(p1, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
        fs.utimesSync(p2, new Date(1_700_000_060_000), new Date(1_700_000_060_000));

        assert.equal(findNewestCachedAgent(tmp.cacheDir, process.platform), p2);
        assert.equal(versionDirFromAgentPath(tmp.cacheDir, p2, process.platform), "0.2.2");
        assert.equal(versionDirFromAgentPath(tmp.cacheDir, "/elsewhere/mcu-debug-agent", process.platform), null);
        assert.deepEqual(pruneOldAgents(tmp.cacheDir, new Set(["0.2.1", "0.2.2"]), 1, process.platform), []);
    } finally {
        tmp.cleanup();
    }
});
