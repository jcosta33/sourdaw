import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readCustomLaneId, registerCustomLane } from '../customLanePath.ts';
import { githubAuthorizationGitEnv } from '../githubAppIdentity.ts';
import { detectAuthorLane } from '../resourceGuard.ts';

const RECORD_FILE = 'sourdaw-custom-lane.json';

function refusalMessage(lane: string): string {
    return `explicit lane registration does not match the live worktree: ${lane}`;
}

type IdentityParts = [device: number, inode: number, birthtimeMs: number];

type LaneRecord = {
    id: unknown;
    binding: Record<string, unknown>;
};

type WrittenLaneRecord = {
    id: unknown;
    binding: unknown;
};

type ExternalLaneFixture = {
    workspace: string;
    primaryRoot: string;
    lane: string;
    siblingLane: string;
    siblingGitdir: string;
    laneName: string;
    headSha: string;
    recordPath: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readLaneRecord(recordPath: string): LaneRecord {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, 'utf8'));
    if (!isRecord(parsed)) {
        throw new Error(`fixture record at ${recordPath} is not an object`);
    }
    const binding = parsed.binding;
    if (!('id' in parsed) || !isRecord(binding)) {
        throw new Error(`fixture record at ${recordPath} has no id and binding`);
    }
    return { id: parsed.id, binding };
}

function writeLaneRecord(recordPath: string, record: WrittenLaneRecord): void {
    writeFileSync(recordPath, `${JSON.stringify(record)}\n`);
}

function recordedLaneName(record: LaneRecord): string {
    if (typeof record.id !== 'string') {
        throw new TypeError('fixture record has no custom-lane id');
    }
    return record.id;
}

function identityParts(identity: unknown): IdentityParts {
    if (typeof identity !== 'string') {
        throw new TypeError('fixture identity is not a string');
    }
    const parsed: unknown = JSON.parse(identity);
    if (!Array.isArray(parsed) || parsed.length !== 3) {
        throw new Error('fixture identity is not a three-element array');
    }
    const [device, inode, birthtimeMs] = parsed;
    if (typeof device !== 'number' || typeof inode !== 'number' || typeof birthtimeMs !== 'number') {
        throw new TypeError('fixture identity is not numeric');
    }
    return [device, inode, birthtimeMs];
}

function replaceBinding(record: LaneRecord, changes: Record<string, unknown>): LaneRecord {
    return { ...record, binding: { ...record.binding, ...changes } };
}

function driftIdentity(
    record: LaneRecord,
    field: 'checkout' | 'administration',
    slot: 0 | 1 | 2,
    delta: number
): LaneRecord {
    const identity = identityParts(record.binding[field]);
    identity[slot] = identity[slot] + delta;
    return replaceBinding(record, { [field]: JSON.stringify(identity) });
}

function createExternalLanes(): ExternalLaneFixture {
    const systemTemporaryDirectory = process.platform === 'win32' ? tmpdir() : '/tmp';
    const workspace = realpathSync(mkdtempSync(join(systemTemporaryDirectory, 'sourdaw-custom-lane-binding-')));
    const primaryRoot = join(workspace, 'primary');
    mkdirSync(primaryRoot);
    const env = githubAuthorizationGitEnv();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: primaryRoot, env, encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('commit', '--allow-empty', '-m', 'chore: primary');

    const lane = join(workspace, 'first', 'sourdaw');
    const siblingLane = join(workspace, 'second', 'sourdaw');
    git('worktree', 'add', '-b', 'fix/first', lane);
    git('worktree', 'add', '-b', 'fix/second', siblingLane);
    registerCustomLane(primaryRoot, lane);

    const gitdir = (path: string) =>
        execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: path, env, encoding: 'utf8' }).trim();
    const recordPath = join(gitdir(lane), RECORD_FILE);
    return {
        workspace,
        primaryRoot,
        lane,
        siblingLane,
        siblingGitdir: gitdir(siblingLane),
        laneName: recordedLaneName(readLaneRecord(recordPath)),
        headSha: git('rev-parse', 'HEAD').trim(),
        recordPath,
    };
}

function expectRefusalAfter(mutate: (record: LaneRecord, fixture: ExternalLaneFixture) => WrittenLaneRecord): void {
    const fixture = createExternalLanes();
    try {
        writeLaneRecord(fixture.recordPath, mutate(readLaneRecord(fixture.recordPath), fixture));
        expect(() => readCustomLaneId(fixture.primaryRoot, fixture.lane)).toThrow(refusalMessage(fixture.lane));
    } finally {
        rmSync(fixture.workspace, { recursive: true, force: true });
    }
}

describe('custom-lane binding', () => {
    it('accepts a record whose only drift from the live checkout is the mount device', () => {
        const fixture = createExternalLanes();
        try {
            const record = readLaneRecord(fixture.recordPath);
            writeLaneRecord(fixture.recordPath, driftIdentity(record, 'checkout', 0, 1));

            expect(readCustomLaneId(fixture.primaryRoot, fixture.lane)).toBe(fixture.laneName);
            expect(detectAuthorLane(fixture.lane)).toEqual({
                primaryRoot: fixture.primaryRoot,
                laneName: fixture.laneName,
                branch: 'fix/first',
                headSha: fixture.headSha,
                worktreePath: fixture.lane,
            });
        } finally {
            rmSync(fixture.workspace, { recursive: true, force: true });
        }
    });

    it('refuses a record whose checkout inode differs', () => {
        expectRefusalAfter((record) => driftIdentity(record, 'checkout', 1, 2));
    });

    it('refuses a record whose checkout birth time differs', () => {
        expectRefusalAfter((record) => driftIdentity(record, 'checkout', 2, 3));
    });

    it('refuses a record whose administration mount device differs', () => {
        expectRefusalAfter((record) => driftIdentity(record, 'administration', 0, 4));
    });

    it('refuses a record whose administration inode differs', () => {
        expectRefusalAfter((record) => driftIdentity(record, 'administration', 1, 5));
    });

    it('refuses a record whose administration birth time differs', () => {
        expectRefusalAfter((record) => driftIdentity(record, 'administration', 2, 6));
    });

    it('refuses a record whose path differs from the live worktree', () => {
        expectRefusalAfter((record, fixture) => replaceBinding(record, { path: fixture.siblingLane }));
    });

    it('refuses a record whose gitdir differs from the live worktree', () => {
        expectRefusalAfter((record, fixture) => replaceBinding(record, { gitdir: fixture.siblingGitdir }));
    });

    it('refuses a record whose primaryRoot differs', () => {
        expectRefusalAfter((record, fixture) => replaceBinding(record, { primaryRoot: fixture.siblingLane }));
    });

    it('refuses a record whose custom-lane id is invalid', () => {
        expectRefusalAfter((record) => ({ ...record, id: 'custom-not-a-lane-id' }));
    });

    it('refuses a record whose binding is not an object', () => {
        expectRefusalAfter((record) => ({ ...record, binding: 'not-a-binding' }));
    });

    it('refuses a record whose binding omits the administration identity', () => {
        expectRefusalAfter((record) => {
            const binding = Object.fromEntries(
                Object.entries(record.binding).filter(([key]) => key !== 'administration')
            );
            return { ...record, binding };
        });
    });

    it('refuses a record whose binding carries an extra field', () => {
        expectRefusalAfter((record) => ({ ...record, binding: { ...record.binding, unexpected: 'field' } }));
    });

    it('refuses a record whose checkout identity is not a string', () => {
        expectRefusalAfter((record) => {
            const checkout = identityParts(record.binding.checkout);
            return replaceBinding(record, { checkout });
        });
    });

    it('refuses a record whose checkout identity is not valid JSON', () => {
        expectRefusalAfter((record) => replaceBinding(record, { checkout: 'not-json' }));
    });

    it('refuses a record whose checkout identity is not a three-element array', () => {
        expectRefusalAfter((record) => {
            const [device, inode] = identityParts(record.binding.checkout);
            return replaceBinding(record, { checkout: JSON.stringify([device, inode]) });
        });
    });

    it('returns undefined when the record file is missing', () => {
        const fixture = createExternalLanes();
        try {
            rmSync(fixture.recordPath);
            expect(readCustomLaneId(fixture.primaryRoot, fixture.lane)).toBeUndefined();
        } finally {
            rmSync(fixture.workspace, { recursive: true, force: true });
        }
    });
});
