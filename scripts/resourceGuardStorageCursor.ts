import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readSync,
    readdirSync,
    renameSync,
    rmdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

// Tokens name storage directories, claim payloads and recovery cursor entries. A token is
// accepted only when it is a version-4 UUID so untrusted names never become paths.
export const guardStorageTokenPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export const RECOVERY_CURSOR_FILES = {
    direct: '.recovery-cursor.direct',
    claims: '.recovery-cursor.claims',
} as const;
export const RECOVERY_CURSOR_MAX_BYTES = 64;

// Cursor files are untrusted local metadata: the no-follow open is the first file-system
// access and every validation uses the opened descriptor, so a bounded regular-file read
// never follows a symlink and accepts only a UUID token. Anything else grants no ordering,
// and the pass uses its random fallback start.
function readRecoveryCursorToken(path: string): string | false {
    // Without no-follow and nonblocking opens, cursor inspection is unavailable: cursor paths
    // stay untrusted and the pass keeps its random fallback start.
    if (!(constants.O_NOFOLLOW > 0) || !(constants.O_NONBLOCK > 0)) {
        return false;
    }
    let fd: number;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return false;
    }
    try {
        try {
            const opened = fstatSync(fd);
            if (!opened.isFile() || opened.size > RECOVERY_CURSOR_MAX_BYTES) {
                return false;
            }
            const buffer = Buffer.allocUnsafe(RECOVERY_CURSOR_MAX_BYTES + 1);
            const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
            if (bytesRead !== opened.size || bytesRead > RECOVERY_CURSOR_MAX_BYTES) {
                return false;
            }
            const token = buffer.subarray(0, bytesRead).toString('utf8');
            return guardStorageTokenPattern.test(token) ? token : false;
        } finally {
            closeSync(fd);
        }
    } catch {
        return false;
    }
}

export function readRecoveryCursor(root: string, name: string): string | undefined {
    const token = readRecoveryCursorToken(join(root, name));
    return token === false ? undefined : token;
}

function removeRecoveryCursorCandidate(path: string): boolean {
    try {
        unlinkSync(path);
        return true;
    } catch {
        // A failed best-effort cleanup must not escape recovery either.
        return false;
    }
}

// Atomic and best-effort: concurrent writers replace the directory entry independently and a
// failed cursor write must never fail a guard run. Reports whether the cursor was replaced.
// Rename replaces a symlink itself, never its target. If a non-symlink directory occupies the
// cursor path in the already validated root, only an empty directory is removed to place the
// cursor; anything else is reported as a failed write.
export function writeRecoveryCursor(root: string, name: string, token: string): boolean {
    if (!guardStorageTokenPattern.test(token)) {
        return false;
    }
    const destination = join(root, name);
    const candidate = join(root, `${name}.${randomUUID()}.candidate`);
    let created = false;
    try {
        writeFileSync(candidate, token, { flag: 'wx', mode: 0o600 });
        created = true;
        try {
            renameSync(candidate, destination);
            created = false;
            return true;
        } catch {
            const metadata = lstatSync(destination);
            if (metadata.isSymbolicLink() || !metadata.isDirectory() || readdirSync(destination).length > 0) {
                return false;
            }
            const rechecked = lstatSync(destination);
            if (rechecked.isSymbolicLink() || !rechecked.isDirectory()) {
                return false;
            }
            rmdirSync(destination);
            renameSync(candidate, destination);
            created = false;
            return true;
        }
    } catch {
        return false;
    } finally {
        if (created) {
            removeRecoveryCursorCandidate(candidate);
        }
    }
}

// A stored cursor may order this pass only while its destination can still be atomically
// rewritten. That rewrite is the same best-effort atomic replace used after a choice; a
// directory, read-only root or failed write makes the pass fall back to its random start.
export function trustedRecoveryCursor(root: string, name: string): string | undefined {
    const cursor = readRecoveryCursor(root, name);
    return cursor !== undefined && writeRecoveryCursor(root, name, cursor) ? cursor : undefined;
}

export function recoveryFallbackStart(random: () => number, count: number): number {
    if (count <= 0) {
        return 0;
    }
    const value = random();
    if (!Number.isFinite(value)) {
        return 0;
    }
    return Math.min(count - 1, Math.max(0, Math.floor(value * count)));
}

// The sorted token order is independent of readdir order. A trusted stored cursor is advisory
// ordering only: candidate tokens after it (wrapping at the end) are tried in order. Without
// one, the pass starts at its random offset so repeated starts still vary in expectation.
export function recoveryCandidates(tokens: string[], cursor: string | undefined, fallbackStart: number): string[] {
    const sorted = [...tokens].sort();
    if (sorted.length === 0) {
        return sorted;
    }
    if (cursor === undefined) {
        return [...sorted.slice(fallbackStart), ...sorted.slice(0, fallbackStart)];
    }
    const start = sorted.findIndex((token) => token > cursor);
    return start === -1 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
}
