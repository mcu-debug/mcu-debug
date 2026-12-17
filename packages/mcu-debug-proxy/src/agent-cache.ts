// Copyright (c) 2026 MCU-Debug Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type {
    DeployAgentBeginRequest,
    DeployAgentBeginResponse,
    DeployAgentChunkRequest,
    DeployAgentChunkResponse,
    DeployAgentCommitRequest,
    DeployAgentCommitResponse,
    HasAgentRequest,
    HasAgentResponse,
    ProxyAgentRef,
} from "@mcu-debug/shared";

const MAX_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB compressed cap
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MiB decompressed cap (zip-bomb guard)
const UPLOAD_TTL_MS = 10 * 60 * 1000;
const DEFAULT_KEEP_UNPROTECTED = 3;
const VERSION_SEGMENT_RE = /^[0-9A-Za-z._+-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function defaultAgentCacheDir(): string {
    return path.join(os.homedir(), ".mcu-debug", "bin", "agents");
}

export function defaultProxyStateDir(): string {
    return path.join(os.homedir(), ".mcu-debug", "proxy");
}

export function agentExeName(platform: NodeJS.Platform = process.platform): string {
    return platform === "win32" ? "mcu-debug-agent.exe" : "mcu-debug-agent";
}

/** Validate a version directory segment so it can never traverse outside the cache root. */
export function sanitizeVersionSegment(version: string): string {
    if (!version || version.length > 64 || version === "." || version === ".." || version.includes("..") || !VERSION_SEGMENT_RE.test(version)) {
        throw new Error(`Invalid agent version segment: ${JSON.stringify(version)}`);
    }
    return version;
}

export function agentBinaryPath(baseDir: string, version: string, platform: NodeJS.Platform = process.platform): string {
    const safe = sanitizeVersionSegment(version);
    return path.join(baseDir, safe, agentExeName(platform));
}

export function sha256Buffer(buf: Buffer): string {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash("sha256");
        const stream = fs.createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}

function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException)?.code;
        // EPERM means the process exists but belongs to another user/context.
        return code === "EPERM";
    }
}

/**
 * If `exePath` points inside `<baseDir>/<version>/...`, return `<version>`; otherwise `null`.
 */
export function versionDirFromAgentPath(baseDir: string, exePath: string, platform: NodeJS.Platform = process.platform): string | null {
    if (!exePath) {
        return null;
    }
    const resolvedBase = path.resolve(baseDir);
    const resolvedExe = path.resolve(exePath);
    const normBase = platform === "win32" ? resolvedBase.toLowerCase() : resolvedBase;
    const normExe = platform === "win32" ? resolvedExe.toLowerCase() : resolvedExe;
    const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
    if (!normExe.startsWith(prefix)) {
        return null;
    }
    const rel = resolvedExe.slice(resolvedBase.length).replace(/^[/\\]+/, "");
    const firstSegment = rel.split(/[/\\]/)[0];
    return firstSegment || null;
}

/**
 * Inspect `~/.mcu-debug/proxy/<instance>/endpoint.json` for any currently live Probe Agent
 * daemons and return the cache version directory names they are using.
 */
export function collectInUseVersionsFromEndpoints(proxyStateDir: string, baseDir: string, platform: NodeJS.Platform = process.platform): Set<string> {
    const inUse = new Set<string>();
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(proxyStateDir, { withFileTypes: true });
    } catch {
        return inUse;
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) {
            continue;
        }
        const endpointPath = path.join(proxyStateDir, entry.name, "endpoint.json");
        try {
            const raw = JSON.parse(fs.readFileSync(endpointPath, "utf8")) as {
                pid?: unknown;
                version?: unknown;
                exe?: { path?: unknown };
            };
            if (typeof raw.pid !== "number" || !isPidAlive(raw.pid)) {
                continue;
            }
            if (typeof raw.version === "string" && raw.version) {
                inUse.add(raw.version);
            }
            if (typeof raw.exe?.path === "string" && raw.exe.path) {
                const seg = versionDirFromAgentPath(baseDir, raw.exe.path, platform);
                if (seg) {
                    inUse.add(seg);
                }
            }
        } catch {
            // Corrupt or racing endpoint file — skip.
        }
    }
    return inUse;
}

/**
 * Find the most recently modified cached agent binary under `baseDir`, or `null` if none exists.
 */
export function findNewestCachedAgent(baseDir: string, platform: NodeJS.Platform = process.platform): string | null {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
        return null;
    }
    const exeName = agentExeName(platform);
    const candidates: Array<{ filePath: string; mtimeMs: number; name: string }> = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) {
            continue;
        }
        const filePath = path.join(baseDir, entry.name, exeName);
        try {
            const st = fs.statSync(filePath);
            if (st.isFile()) {
                candidates.push({ filePath, mtimeMs: st.mtimeMs, name: entry.name });
            }
        } catch {
            // Incomplete directory — skip.
        }
    }
    if (candidates.length === 0) {
        return null;
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    return candidates[0].filePath;
}

/**
 * Prune older cached version directories under `baseDir`, NEVER deleting anything in
 * `protectedVersions`. Keeps the newest `keepCount` unprotected directories by mtime.
 * Returns the list of pruned directory names.
 */
export function pruneOldAgents(baseDir: string, protectedVersions: ReadonlySet<string>, keepCount: number = DEFAULT_KEEP_UNPROTECTED, platform: NodeJS.Platform = process.platform): string[] {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
        return [];
    }
    const exeName = agentExeName(platform);
    const unprotected: Array<{ name: string; dirPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) {
            continue;
        }
        if (protectedVersions.has(entry.name)) {
            continue;
        }
        const dirPath = path.join(baseDir, entry.name);
        let mtimeMs = 0;
        try {
            const binPath = path.join(dirPath, exeName);
            mtimeMs = fs.existsSync(binPath) ? fs.statSync(binPath).mtimeMs : fs.statSync(dirPath).mtimeMs;
        } catch {
            mtimeMs = 0;
        }
        unprotected.push({ name: entry.name, dirPath, mtimeMs });
    }
    unprotected.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    const pruned: string[] = [];
    for (const victim of unprotected.slice(Math.max(0, keepCount))) {
        try {
            fs.rmSync(victim.dirPath, { recursive: true, force: true });
            pruned.push(victim.name);
        } catch {
            // Best-effort: Windows locks an active .exe with EBUSY/EPERM.
        }
    }
    return pruned;
}

interface ActiveUpload {
    version: string;
    sha256: string;
    totalBytes: number;
    nextSeq: number;
    receivedBytes: number;
    chunks: Buffer[];
    createdAt: number;
}

export interface CommitUploadHooks {
    /**
     * Called when renaming over an existing target fails with EBUSY/EPERM/EACCES (Windows same-version
     * dev rebuild while the old daemon is still running). Should ask the running daemon to exit.
     */
    onLockedTarget?: (targetPath: string, version: string) => Promise<void>;
    /**
     * Extra in-use versions (e.g. gathered from `proxy --status`) that must not be pruned.
     */
    getProtectedVersions?: (committedPath: string) => Promise<ReadonlySet<string>>;
    keepUnprotected?: number;
}

function isLockError(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

export class AgentCache {
    private readonly uploads = new Map<string, ActiveUpload>();

    constructor(
        public readonly baseDir: string = defaultAgentCacheDir(),
        public readonly proxyStateDir: string = defaultProxyStateDir(),
        public readonly platform: NodeJS.Platform = process.platform,
    ) {}

    public async hasAgent(req: HasAgentRequest): Promise<HasAgentResponse> {
        const version = sanitizeVersionSegment(req.version);
        if (!SHA256_RE.test(req.sha256)) {
            throw new Error(`Invalid sha256 digest: ${JSON.stringify(req.sha256)}`);
        }
        const targetPath = agentBinaryPath(this.baseDir, version, this.platform);
        try {
            const st = fs.statSync(targetPath);
            if (!st.isFile()) {
                return { present: false };
            }
            const actual = await sha256File(targetPath);
            if (actual.toLowerCase() === req.sha256.toLowerCase()) {
                return { present: true, path: targetPath };
            }
        } catch {
            // Not present or unreadable.
        }
        return { present: false };
    }

    public resolveAgentPath(ref?: ProxyAgentRef): string | null {
        if (ref?.version) {
            const candidate = agentBinaryPath(this.baseDir, ref.version, this.platform);
            try {
                if (fs.statSync(candidate).isFile()) {
                    return candidate;
                }
            } catch {
                // Missing.
            }
            return null;
        }
        return findNewestCachedAgent(this.baseDir, this.platform);
    }

    public beginUpload(req: DeployAgentBeginRequest): DeployAgentBeginResponse {
        const version = sanitizeVersionSegment(req.version);
        if (!SHA256_RE.test(req.sha256)) {
            throw new Error(`Invalid sha256 digest: ${JSON.stringify(req.sha256)}`);
        }
        if (req.encoding !== "gzip") {
            throw new Error(`Unsupported agent upload encoding: ${String(req.encoding)}`);
        }
        if (!Number.isInteger(req.totalBytes) || req.totalBytes <= 0 || req.totalBytes > MAX_UPLOAD_BYTES) {
            throw new Error(`Invalid agent upload totalBytes: ${req.totalBytes}`);
        }
        this.sweepStaleUploads();
        const uploadId = crypto.randomUUID();
        this.uploads.set(uploadId, {
            version,
            sha256: req.sha256.toLowerCase(),
            totalBytes: req.totalBytes,
            nextSeq: 0,
            receivedBytes: 0,
            chunks: [],
            createdAt: Date.now(),
        });
        return { uploadId };
    }

    public appendChunk(req: DeployAgentChunkRequest): DeployAgentChunkResponse {
        const upload = this.uploads.get(req.uploadId);
        if (!upload) {
            throw new Error(`Unknown or expired uploadId: ${req.uploadId}`);
        }
        if (req.seq !== upload.nextSeq) {
            throw new Error(`Out-of-order upload chunk: expected seq ${upload.nextSeq}, got ${req.seq}`);
        }
        const buf = Buffer.from(req.dataBase64, "base64");
        if (upload.receivedBytes + buf.length > upload.totalBytes) {
            this.uploads.delete(req.uploadId);
            throw new Error(`Upload exceeded declared totalBytes (${upload.totalBytes})`);
        }
        upload.chunks.push(buf);
        upload.receivedBytes += buf.length;
        upload.nextSeq++;
        return { ok: true, numBytes: buf.length, totalBytes: upload.receivedBytes };
    }

    public async commitUpload(req: DeployAgentCommitRequest, hooks?: CommitUploadHooks): Promise<DeployAgentCommitResponse> {
        const upload = this.uploads.get(req.uploadId);
        if (!upload) {
            throw new Error(`Unknown or expired uploadId: ${req.uploadId}`);
        }
        this.uploads.delete(req.uploadId);

        if (upload.receivedBytes !== upload.totalBytes) {
            throw new Error(`Incomplete agent upload: received ${upload.receivedBytes} of ${upload.totalBytes} bytes`);
        }

        const compressed = Buffer.concat(upload.chunks, upload.receivedBytes);
        let decompressed: Buffer;
        try {
            decompressed = zlib.gunzipSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
        } catch (err) {
            throw new Error(`Failed to decompress uploaded agent binary: ${err}`);
        }

        const actualHash = sha256Buffer(decompressed);
        if (actualHash !== upload.sha256) {
            throw new Error(`Uploaded agent SHA-256 mismatch: expected ${upload.sha256}, got ${actualHash}`);
        }

        const targetPath = agentBinaryPath(this.baseDir, upload.version, this.platform);
        const targetDir = path.dirname(targetPath);
        fs.mkdirSync(targetDir, { recursive: true });

        const tmpPath = path.join(targetDir, `.mcu-debug-agent.tmp.${crypto.randomUUID()}`);
        try {
            fs.writeFileSync(tmpPath, decompressed);
            if (this.platform !== "win32") {
                fs.chmodSync(tmpPath, 0o755);
            }
            await this.renameWithLockRetry(tmpPath, targetPath, upload.version, hooks?.onLockedTarget);
        } catch (err) {
            try {
                fs.rmSync(tmpPath, { force: true });
            } catch {
                // Best-effort temp cleanup.
            }
            throw err;
        }

        const protectedVersions = collectInUseVersionsFromEndpoints(this.proxyStateDir, this.baseDir, this.platform);
        protectedVersions.add(upload.version);
        if (hooks?.getProtectedVersions) {
            try {
                for (const v of await hooks.getProtectedVersions(targetPath)) {
                    protectedVersions.add(v);
                }
            } catch {
                // Best-effort status check; endpoint.json + committed version remain protected.
            }
        }
        pruneOldAgents(this.baseDir, protectedVersions, hooks?.keepUnprotected ?? DEFAULT_KEEP_UNPROTECTED, this.platform);

        return { path: targetPath };
    }

    private async renameWithLockRetry(tmpPath: string, targetPath: string, version: string, onLockedTarget?: (targetPath: string, version: string) => Promise<void>): Promise<void> {
        try {
            fs.renameSync(tmpPath, targetPath);
            return;
        } catch (err) {
            if (!isLockError(err) || !onLockedTarget) {
                throw err;
            }
        }
        await onLockedTarget(targetPath, version);
        let lastErr: unknown;
        for (let attempt = 0; attempt < 10; attempt++) {
            try {
                fs.renameSync(tmpPath, targetPath);
                return;
            } catch (err) {
                lastErr = err;
                if (!isLockError(err)) {
                    throw err;
                }
                await new Promise((r) => setTimeout(r, 200));
            }
        }
        throw lastErr;
    }

    private sweepStaleUploads(): void {
        const now = Date.now();
        for (const [id, up] of this.uploads) {
            if (now - up.createdAt > UPLOAD_TTL_MS) {
                this.uploads.delete(id);
            }
        }
    }
}
