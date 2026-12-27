import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGuardStorage, type StorageProcessIdentity } from './resourceGuardStorage.ts';

async function waitUntil(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!predicate()) {
        assert(Date.now() <= deadline, 'native unit storage proof timed out');
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

function identityState(identity: StorageProcessIdentity): 'alive' | 'dead' {
    try {
        process.kill(identity.pid, 0);
        return 'alive';
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'alive';
    }
}

async function verify(): Promise<void> {
    assert.equal(process.platform, 'linux');
    const uid = process.getuid?.();
    assert(uid !== undefined && uid > 0, 'native unit storage proof must be unprivileged');
    const root = mkdtempSync(join(tmpdir(), 'unit-file-proof-'));
    const storage = createGuardStorage({
        root: join(root, 'storage'),
        token: randomUUID(),
        owner: { pid: process.pid, startedAt: 'unit-file-proof' },
        ports: {
            identityState,
            sessionState: (owner) => {
                if (owner.child !== undefined && identityState(owner.child) !== 'dead') {
                    return 'alive';
                }
                return owner.tracked.some((tracked) => identityState(tracked) !== 'dead') ? 'alive' : 'dead';
            },
        },
    });
    const program = [
        'import os, sys',
        'temp = sys.stdin.readline().rstrip("\\n")',
        'os.chdir(temp)',
        'fd = os.open("held", os.O_CREAT | os.O_WRONLY, 0o600)',
        'os.write(fd, b"live storage consumer")',
        'print(os.getpid(), flush=True)',
        'sys.stdin.readline()',
    ].join('\n');
    const child = spawn('python3', ['-c', program], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    let startupError: Error | undefined;
    let closed = false;
    let output = '';
    child.on('error', (error) => {
        startupError = error;
    });
    child.on('close', () => {
        closed = true;
    });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
    });
    child.stderr.resume();
    try {
        child.stdin.write(`${storage.tempDirectory}\n`);
        await waitUntil(() => {
            if (startupError !== undefined) {
                throw startupError;
            }
            assert(output.length < 1024, 'native unit storage proof output exceeded its bound');
            assert(!closed, 'Python storage consumer exited before admission');
            return /^\d+\n$/.test(output);
        });
        assert.equal(Number(output.trim()), child.pid);
        assert(child.pid !== undefined);
        const childIdentity: StorageProcessIdentity = { pid: child.pid, startedAt: 'python-child' };
        storage.recordProcesses(childIdentity, new Map([[child.pid, childIdentity.startedAt]]));
        assert.equal(await storage.release(true), false, 'live storage consumer must retain storage');
        assert(existsSync(storage.tempDirectory));
        assert(existsSync(join(storage.tempDirectory, 'held')));
    } finally {
        if (!closed) {
            child.kill('SIGKILL');
        }
        await waitUntil(() => closed);
        assert.equal(await storage.release(true), true, 'native storage must reclaim after child reaping');
        assert(!existsSync(storage.tempDirectory));
        rmSync(root, { recursive: true });
    }
    console.info(`unit storage isolation proved: uid=${uid} live-child=retained reaped-child=reclaimed`);
}

await verify();
