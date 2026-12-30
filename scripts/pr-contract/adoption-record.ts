import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import {
    GUARD_FAILURES_DIR,
    guardFailureReceiptPath,
    parseGuardFailureReceipt,
    type GuardFailureReceipt,
} from '../guardFailureReceipt.ts';

import { isLaneBranch } from './lane-contract.ts';
import { fail } from './shared.ts';

/** Present custody is deliberately separate from historical stack/fork evidence. */
export type AdoptedPullRequest = {
    number: number;
    id: string;
    repository: string;
    authorId: string;
    branch: string;
    base: string;
    head: string;
};
export type LaneAdoption = {
    version: 1;
    kind: 'present-pr-custody';
    pullRequest: AdoptedPullRequest;
    lanePath: string;
    model: string;
    sourceCommit: string;
    nonce: string;
    createdAt: string;
};
export type LaneAdoptionIntent = {
    version: 1;
    kind: 'present-pr-publication';
    nonce: string;
    oldHead: string;
    head: string;
};

function adoptionObject(value: unknown, requiredKeys: string[], optionalKeys: string[] = []): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('invalid present adoption object');
    }
    const row = value as Record<string, unknown>;
    const allowed = new Set([...requiredKeys, ...optionalKeys]);
    if (requiredKeys.some((key) => !Object.hasOwn(row, key)) || Object.keys(row).some((key) => !allowed.has(key))) {
        fail('unexpected present adoption fields');
    }
    return row;
}
export function adoptionText(value: unknown, pattern: RegExp): string {
    if (typeof value !== 'string' || !pattern.test(value)) {
        fail('invalid present adoption value');
    }
    return value;
}
export const ADOPTION_SHA = /^[0-9a-f]{40}$/;
const ADOPTION_NONCE = /^[0-9a-f-]{36}$/;
const ADOPTION_REF = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/;
function adoptionRef(value: unknown): string {
    const ref = adoptionText(value, ADOPTION_REF);
    if (ref.includes('..') || ref.includes('//') || ref.endsWith('/') || ref.endsWith('.lock')) {
        fail('invalid present adoption ref');
    }
    return ref;
}
export function parseAdoptedPullRequest(value: unknown): AdoptedPullRequest {
    const row = adoptionObject(
        value,
        ['number', 'id', 'repository', 'authorId', 'branch', 'base', 'head'],
        ['baseHead']
    );
    if (typeof row.number !== 'number' || !Number.isSafeInteger(row.number) || row.number < 1) {
        fail('invalid adopted pull request number');
    }
    const branch = adoptionRef(row.branch);
    if (!isLaneBranch(branch)) {
        fail('adoption requires a conforming existing lane branch');
    }
    if (Object.hasOwn(row, 'baseHead')) {
        adoptionText(row.baseHead, ADOPTION_SHA);
    }
    return {
        number: row.number,
        id: adoptionText(row.id, /^PR_[A-Za-z0-9_-]{1,180}$/),
        repository: adoptionText(row.repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
        authorId: adoptionText(row.authorId, /^BOT_[A-Za-z0-9_-]{1,180}$/),
        branch,
        base: adoptionRef(row.base),
        head: adoptionText(row.head, ADOPTION_SHA),
    };
}
export function parseLaneAdoption(raw: string): LaneAdoption {
    const row = adoptionObject(JSON.parse(raw), [
        'version',
        'kind',
        'pullRequest',
        'lanePath',
        'model',
        'sourceCommit',
        'nonce',
        'createdAt',
    ]);
    if (row.version !== 1 || row.kind !== 'present-pr-custody') {
        fail('invalid present adoption format');
    }
    const lanePath = adoptionText(row.lanePath, /^[^\r\n\0]{1,4096}$/);
    if (!isAbsolute(lanePath) || resolve(lanePath) !== lanePath) {
        fail('invalid adopted lane path');
    }
    const createdAt = adoptionText(row.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    if (!Number.isFinite(Date.parse(createdAt))) {
        fail('invalid adoption time');
    }
    return {
        version: 1,
        kind: 'present-pr-custody',
        pullRequest: parseAdoptedPullRequest(row.pullRequest),
        lanePath,
        model: adoptionText(row.model, /^[a-z0-9][a-z0-9.+-]{0,39}$/),
        sourceCommit: adoptionText(row.sourceCommit, ADOPTION_SHA),
        nonce: adoptionText(row.nonce, ADOPTION_NONCE),
        createdAt,
    };
}
export function parseLaneAdoptionIntent(raw: string): LaneAdoptionIntent {
    const row = adoptionObject(JSON.parse(raw), ['version', 'kind', 'nonce', 'oldHead', 'head']);
    if (row.version !== 1 || row.kind !== 'present-pr-publication') {
        fail('invalid adoption publication format');
    }
    return {
        version: 1,
        kind: 'present-pr-publication',
        nonce: adoptionText(row.nonce, ADOPTION_NONCE),
        oldHead: adoptionText(row.oldHead, ADOPTION_SHA),
        head: adoptionText(row.head, ADOPTION_SHA),
    };
}
export function laneAdoptionPath(primaryRoot: string, branch: string, intent = false): string {
    if (!isLaneBranch(branch)) {
        fail('invalid adopted branch');
    }
    return join(
        primaryRoot,
        '.agents',
        'lane-adoptions',
        `${encodeURIComponent(branch)}${intent ? '.publication' : ''}.json`
    );
}
function assertAdoptionDirectories(primaryRoot: string, create: boolean): void {
    for (const directory of [join(primaryRoot, '.agents'), join(primaryRoot, '.agents', 'lane-adoptions')]) {
        if (create) {
            try {
                mkdirSync(directory);
            } catch (error) {
                if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
                    throw error;
                }
            }
        }
        try {
            const stat = lstatSync(directory);
            if (!stat.isDirectory() || stat.isSymbolicLink()) {
                fail('adoption directory is not a private repository directory');
            }
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && !create) {
                return;
            }
            throw error;
        }
    }
}
export function readLaneAdoptionRecord(
    primaryRoot: string,
    branch: string,
    intent: true
): LaneAdoptionIntent | undefined;
export function readLaneAdoptionRecord(primaryRoot: string, branch: string, intent?: false): LaneAdoption | undefined;
export function readLaneAdoptionRecord(
    primaryRoot: string,
    branch: string,
    intent = false
): LaneAdoption | LaneAdoptionIntent | undefined {
    assertAdoptionDirectories(primaryRoot, false);
    let fd: number;
    try {
        fd = openSync(
            laneAdoptionPath(primaryRoot, branch, intent),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return undefined;
        }
        throw error;
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > 32768) {
            fail('adoption record is not a bounded regular file');
        }
        const raw = readFileSync(fd, 'utf8');
        if (raw.length > 32768) {
            fail('oversized adoption record');
        }
        const record = intent ? parseLaneAdoptionIntent(raw) : parseLaneAdoption(raw);
        if (!intent && 'pullRequest' in record && record.pullRequest.branch !== branch) {
            fail('adoption record branch mismatch');
        }
        return record;
    } finally {
        closeSync(fd);
    }
}
/** Link publication makes the complete immutable record visible, never a partial JSON write. */
export function saveLaneAdoptionRecord(
    primaryRoot: string,
    branch: string,
    record: LaneAdoption | LaneAdoptionIntent
): void {
    const intent = record.kind === 'present-pr-publication';
    const raw = JSON.stringify(record);
    if (intent) {
        parseLaneAdoptionIntent(raw);
    } else {
        parseLaneAdoption(raw);
    }
    assertAdoptionDirectories(primaryRoot, true);
    const path = laneAdoptionPath(primaryRoot, branch, intent);
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, raw, { flag: 'wx', mode: 0o600 });
    try {
        linkSync(temporary, path);
    } finally {
        unlinkSync(temporary);
    }
}

/** A fresh checkout must not evade a failure retained under the branch's former lane name. */
export function assertNoAdoptionGuardFailure(primaryRoot: string, branch: string): void {
    const directory = join(primaryRoot, GUARD_FAILURES_DIR);
    try {
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
            fail('guard failure directory is redirected');
        }
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return;
        }
        throw error;
    }
    for (const file of readdirSync(directory)) {
        if (!file.endsWith('.json')) {
            continue;
        }
        if (parseGuardFailureReceipt(readGuardFailureEvidence(join(directory, file))).branch === branch) {
            fail('adoption refuses unresolved guard-failure evidence for this branch');
        }
    }
}
/** Checks and reads one descriptor so the evidence cannot be swapped between the check and the read. */
function readGuardFailureEvidence(path: string): string {
    let fd: number;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ELOOP') {
            fail('guard failure evidence is redirected');
        }
        throw error;
    }
    try {
        const descriptor = fstatSync(fd);
        const current = lstatSync(path);
        if (
            !descriptor.isFile() ||
            !current.isFile() ||
            current.isSymbolicLink() ||
            descriptor.dev !== current.dev ||
            descriptor.ino !== current.ino
        ) {
            fail('guard failure evidence is redirected');
        }
        return readFileSync(fd, 'utf8');
    } finally {
        closeSync(fd);
    }
}

export function readGuardFailureReceipt(primaryRoot: string, laneName: string): GuardFailureReceipt | undefined {
    const path = guardFailureReceiptPath(primaryRoot, laneName);
    try {
        return parseGuardFailureReceipt(readGuardFailureEvidence(path), path);
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return undefined;
        }
        throw error;
    }
}
