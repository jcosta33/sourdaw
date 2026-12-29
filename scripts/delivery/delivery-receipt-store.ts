import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';

import { trustedDeliveryGitEnv } from '../deliveryGit.ts';
import { fail } from '../prContract.ts';
import { parseJsonWithoutDuplicateMembers } from '../uniqueKeyJson.ts';

import {
    type CurrentPersistedMergeRecoveredDeliveryReceiptAuthority,
    type CurrentPersistedPreparedDeliveryReceiptAuthority,
    type CurrentPersistedReleasedDeliveryReceiptAuthority,
    type DeliveryReceiptAuthorityExpectation,
    type PersistedDeliveryReceiptAuthority,
    type PersistedPreparedPostMergeValidation,
    type StoredCurrentDeliveryReceiptAuthority,
    type StoredDeliveryReceiptAuthority,
} from './contracts.ts';
import {
    isCurrentPersistedDeliveryReceiptAuthority,
    matchesDeliveryReceiptAuthorityExpectation,
    samePersistedDeliveryReceiptAuthority,
} from './delivery-receipt-state.ts';

type DeliveryReceiptAuthority = StoredDeliveryReceiptAuthority;

function deliveryReceiptAuthorityRef(number: number): string {
    if (!Number.isSafeInteger(number) || number <= 0) {
        fail('delivery receipt authority requires a positive pull-request number');
    }
    return `refs/sourdaw/delivery-receipt/pr-${number}`;
}

function deliveryLockGit(primaryRoot: string, args: string[], input?: string) {
    const options: {
        cwd: string;
        env: NodeJS.ProcessEnv;
        encoding: 'utf8';
        shell: false;
        input?: string;
    } = {
        cwd: primaryRoot,
        env: trustedDeliveryGitEnv(),
        encoding: 'utf8',
        shell: false,
    };
    if (input !== undefined) {
        options.input = input;
    }
    return spawnSync('git', args, options);
}

function deliveryObjectId(value: string, invalidMessage: string): string {
    const oid = value.trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
        fail(invalidMessage);
    }
    return oid;
}

const PERSISTED_PREPARED_POST_MERGE_VALIDATION_KEYS = new Set([
    'headRefOid',
    'headRefName',
    'baseRefName',
    'title',
    'bodySha256',
    'trackerTarget',
]);
const STORED_DELIVERY_RECEIPT_AUTHORITY_KEYS = new Set([
    'version',
    'phase',
    'receiptId',
    'receiptBody',
    'postMergeValidation',
]);

type StoredCurrentAuthorityRecord = Record<string, unknown> & {
    version: 2;
    phase: StoredCurrentDeliveryReceiptAuthority['phase'];
    receiptId: string;
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value !== '';
}

function hasPreparedPostMergeValidationKeys(value: Record<string, unknown>): boolean {
    const keys = Object.keys(value);
    return (
        (keys.length === 5 || keys.length === 6) &&
        keys.every((key) => PERSISTED_PREPARED_POST_MERGE_VALIDATION_KEYS.has(key))
    );
}

function hasPreparedPostMergeValidationText(value: Record<string, unknown>): boolean {
    return (
        isNonEmptyString(value.headRefOid) &&
        isNonEmptyString(value.headRefName) &&
        isNonEmptyString(value.baseRefName) &&
        typeof value.bodySha256 === 'string' &&
        /^[0-9a-f]{64}$/u.test(value.bodySha256) &&
        (!('title' in value) || isNonEmptyString(value.title))
    );
}

function hasPreparedPostMergeValidationTrackerTarget(value: Record<string, unknown>): boolean {
    return (
        'trackerTarget' in value &&
        (value.trackerTarget === null ||
            (typeof value.trackerTarget === 'number' &&
                Number.isSafeInteger(value.trackerTarget) &&
                value.trackerTarget > 0))
    );
}

function isPersistedPreparedPostMergeValidation(value: unknown): value is PersistedPreparedPostMergeValidation {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const candidate = value as Record<string, unknown>;
    return (
        hasPreparedPostMergeValidationKeys(candidate) &&
        hasPreparedPostMergeValidationText(candidate) &&
        hasPreparedPostMergeValidationTrackerTarget(candidate)
    );
}

function parseDeliveryReceiptAuthorityRecord(contents: string, number: number): Record<string, unknown> {
    let value: unknown;
    try {
        value = parseJsonWithoutDuplicateMembers(contents);
    } catch {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (typeof value !== 'object' || value === null) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    return value as Record<string, unknown>;
}

function storedLegacyDeliveryReceiptAuthority(
    authority: Record<string, unknown>
): DeliveryReceiptAuthority | undefined {
    if (
        Object.keys(authority).length === 2 &&
        authority.version === 1 &&
        isNonEmptyString(authority.receiptId)
    ) {
        return { version: 1, receiptId: authority.receiptId };
    }
    return undefined;
}

function isStoredDeliveryReceiptPhase(value: unknown): value is StoredCurrentDeliveryReceiptAuthority['phase'] {
    return (
        value === 'released' ||
        value === 'prepared' ||
        value === 'merge-authorized' ||
        value === 'terminal'
    );
}

function hasCurrentDeliveryReceiptAuthorityHeader(
    authority: Record<string, unknown>,
    keys: string[]
): authority is StoredCurrentAuthorityRecord {
    return (
        keys.includes('version') &&
        authority.version === 2 &&
        keys.includes('phase') &&
        isStoredDeliveryReceiptPhase(authority.phase) &&
        keys.includes('receiptId') &&
        isNonEmptyString(authority.receiptId) &&
        keys.every((key) => STORED_DELIVERY_RECEIPT_AUTHORITY_KEYS.has(key))
    );
}

function assertCurrentDeliveryReceiptAuthorityDetails(authority: Record<string, unknown>, number: number): void {
    if (
        authority.receiptBody !== undefined &&
        (typeof authority.receiptBody !== 'string' || authority.receiptBody === '')
    ) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (authority.phase === 'released' && authority.postMergeValidation !== undefined) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (
        authority.postMergeValidation !== undefined &&
        !isPersistedPreparedPostMergeValidation(authority.postMergeValidation)
    ) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
}

function parseDeliveryReceiptAuthority(contents: string, number: number): DeliveryReceiptAuthority {
    const authority = parseDeliveryReceiptAuthorityRecord(contents, number);
    const legacy = storedLegacyDeliveryReceiptAuthority(authority);
    if (legacy !== undefined) {
        return legacy;
    }
    const keys = Object.keys(authority);
    if (!hasCurrentDeliveryReceiptAuthorityHeader(authority, keys)) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    assertCurrentDeliveryReceiptAuthorityDetails(authority, number);
    const receiptBody = typeof authority.receiptBody === 'string' ? authority.receiptBody : undefined;
    const postMergeValidation =
        authority.phase !== 'released' && isPersistedPreparedPostMergeValidation(authority.postMergeValidation)
            ? authority.postMergeValidation
            : undefined;
    return storedDeliveryReceiptAuthority(authority.phase, authority.receiptId, receiptBody, postMergeValidation);
}

function writeDeliveryReceiptAuthorityBlob(
    primaryRoot: string,
    authority: DeliveryReceiptAuthority,
    number: number
): string {
    const result = deliveryLockGit(primaryRoot, ['hash-object', '-w', '--stdin'], JSON.stringify(authority));
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        fail(`PR #${number} delivery receipt authority could not be stored`);
    }
    return deliveryObjectId(result.stdout, `PR #${number} delivery receipt authority object identity is malformed`);
}

type DeliveryRefPathKind = 'missing' | 'directory' | 'regular';

type DeliveryRefEntry = {
    resolvedRef: string;
    oid: string;
    symref: string;
};

function classifyDeliveryRefPath(primaryRoot: string, ref: string, number: number, label: string): DeliveryRefPathKind {
    const refPath = deliveryLockGit(primaryRoot, ['rev-parse', '--git-path', ref]);
    if (refPath.error !== undefined) {
        throw refPath.error;
    }
    if (refPath.status !== 0) {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    const exactRefPath = resolve(primaryRoot, refPath.stdout.trim());
    let refStats: ReturnType<typeof lstatSync> | undefined;
    try {
        refStats = lstatSync(exactRefPath);
    } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
            throw error;
        }
        return 'missing';
    }
    if (refStats !== undefined) {
        if (refStats.isDirectory()) {
            return 'directory';
        }
        if (refStats.isFile()) {
            return 'regular';
        }
        fail(`PR #${number} ${label} cannot be verified`);
    }
    return 'missing';
}

function readDeliveryRefEntry(
    primaryRoot: string,
    ref: string,
    number: number,
    label: string
): DeliveryRefEntry | undefined {
    const result = deliveryLockGit(primaryRoot, [
        'for-each-ref',
        '--format=%(refname)%00%(objectname)%00%(symref)',
        '--',
        ref,
    ]);
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    const entries = result.stdout
        .split('\n')
        .filter((entry) => entry.length > 0)
        .map((entry) => entry.split('\u0000'));
    if (entries.length > 1) {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    const entry = entries[0];
    if (entry === undefined) {
        return undefined;
    }
    const [resolvedRef = '', oid = '', symref = ''] = entry;
    return { resolvedRef, oid, symref };
}

function readOptionalDeliveryRefOid(
    primaryRoot: string,
    ref: string,
    number: number,
    label: string
): string | undefined {
    const exactPathKind = classifyDeliveryRefPath(primaryRoot, ref, number, label);
    const entry = readDeliveryRefEntry(primaryRoot, ref, number, label);
    if (entry !== undefined) {
        if (exactPathKind === 'directory') {
            fail(`PR #${number} ${label} cannot be verified`);
        }
        if (entry.resolvedRef !== ref) {
            fail(`PR #${number} ${label} cannot be verified`);
        }
        if (entry.symref !== '') {
            fail(`PR #${number} ${label} cannot be verified`);
        }
        return deliveryObjectId(entry.oid, `PR #${number} ${label} object identity is malformed`);
    }
    if (exactPathKind !== 'missing' && exactPathKind !== 'directory') {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    return undefined;
}

function readDeliveryReceiptAuthorityBlob(primaryRoot: string, oid: string, number: number): DeliveryReceiptAuthority {
    const type = deliveryLockGit(primaryRoot, ['cat-file', '-t', oid]);
    if (type.error !== undefined) {
        throw type.error;
    }
    if (type.status !== 0 || type.stdout.trim() !== 'blob') {
        fail(`PR #${number} delivery receipt authority cannot be verified`);
    }
    const result = deliveryLockGit(primaryRoot, ['cat-file', 'blob', oid]);
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        fail(`PR #${number} delivery receipt authority cannot be verified`);
    }
    return parseDeliveryReceiptAuthority(result.stdout, number);
}

function updateDeliveryLockRef(primaryRoot: string, args: string[]): boolean {
    const result = deliveryLockGit(primaryRoot, ['update-ref', ...args]);
    if (result.error !== undefined) {
        throw result.error;
    }
    return result.status === 0;
}

function toPersistedDeliveryReceiptAuthority(authority: DeliveryReceiptAuthority): PersistedDeliveryReceiptAuthority {
    if (authority.version === 1) {
        return { phase: 'legacy', receiptId: authority.receiptId };
    }
    if (authority.phase === 'released') {
        const released: CurrentPersistedReleasedDeliveryReceiptAuthority = {
            phase: 'released',
            receiptId: authority.receiptId,
        };
        if (authority.receiptBody !== undefined) {
            released.receiptBody = authority.receiptBody;
        }
        return released;
    }
    if (authority.phase === 'prepared') {
        const prepared: CurrentPersistedPreparedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: authority.receiptId,
        };
        if (authority.receiptBody !== undefined) {
            prepared.receiptBody = authority.receiptBody;
        }
        if (authority.postMergeValidation !== undefined) {
            prepared.postMergeValidation = authority.postMergeValidation;
        }
        return prepared;
    }
    const recovered: CurrentPersistedMergeRecoveredDeliveryReceiptAuthority = {
        phase: authority.phase,
        receiptId: authority.receiptId,
    };
    if (authority.receiptBody !== undefined) {
        recovered.receiptBody = authority.receiptBody;
    }
    if (authority.postMergeValidation !== undefined) {
        recovered.postMergeValidation = authority.postMergeValidation;
    }
    return recovered;
}

export function readDeliveryReceiptAuthority(
    primaryRoot: string,
    number: number
): PersistedDeliveryReceiptAuthority | undefined {
    return readDeliveryReceiptAuthorityEntry(primaryRoot, number)?.authority;
}

function readDeliveryReceiptAuthorityEntry(
    primaryRoot: string,
    number: number
): { oid: string; authority: PersistedDeliveryReceiptAuthority } | undefined {
    const oid = readOptionalDeliveryRefOid(
        primaryRoot,
        deliveryReceiptAuthorityRef(number),
        number,
        'delivery receipt authority'
    );
    if (oid === undefined) {
        return undefined;
    }
    return {
        oid,
        authority: toPersistedDeliveryReceiptAuthority(readDeliveryReceiptAuthorityBlob(primaryRoot, oid, number)),
    };
}

function storedDeliveryReceiptAuthority(
    phase: StoredCurrentDeliveryReceiptAuthority['phase'],
    receiptId: string,
    receiptBody: string | undefined,
    postMergeValidation: PersistedPreparedPostMergeValidation | undefined
): StoredCurrentDeliveryReceiptAuthority {
    if (phase === 'released') {
        const stored: CurrentPersistedReleasedDeliveryReceiptAuthority & { version: 2 } = {
            version: 2,
            phase: 'released',
            receiptId,
        };
        if (receiptBody !== undefined) {
            stored.receiptBody = receiptBody;
        }
        return stored;
    }
    if (phase === 'prepared') {
        const stored: CurrentPersistedPreparedDeliveryReceiptAuthority & { version: 2 } = {
            version: 2,
            phase: 'prepared',
            receiptId,
        };
        if (receiptBody !== undefined) {
            stored.receiptBody = receiptBody;
        }
        if (postMergeValidation !== undefined) {
            stored.postMergeValidation = postMergeValidation;
        }
        return stored;
    }
    const stored: CurrentPersistedMergeRecoveredDeliveryReceiptAuthority & { version: 2 } = {
        version: 2,
        phase,
        receiptId,
    };
    if (receiptBody !== undefined) {
        stored.receiptBody = receiptBody;
    }
    if (postMergeValidation !== undefined) {
        stored.postMergeValidation = postMergeValidation;
    }
    return stored;
}

export function writeDeliveryReceiptAuthority(
    primaryRoot: string,
    number: number,
    authority: PersistedDeliveryReceiptAuthority,
    expectedCurrent?: DeliveryReceiptAuthorityExpectation
): void {
    if (!isCurrentPersistedDeliveryReceiptAuthority(authority)) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (authority.receiptId === '') {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (authority.receiptBody !== undefined && authority.receiptBody === '') {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    const postMergeValidation = authority.phase === 'released' ? undefined : authority.postMergeValidation;
    const stored = storedDeliveryReceiptAuthority(
        authority.phase,
        authority.receiptId,
        authority.receiptBody,
        postMergeValidation
    );
    const current = readDeliveryReceiptAuthorityEntry(primaryRoot, number);
    if (
        expectedCurrent !== undefined &&
        !matchesDeliveryReceiptAuthorityExpectation(current?.authority, expectedCurrent)
    ) {
        fail(`PR #${number} delivery receipt authority could not be stored`);
    }
    if (samePersistedDeliveryReceiptAuthority(current?.authority, authority)) {
        return;
    }
    const oid = writeDeliveryReceiptAuthorityBlob(primaryRoot, stored, number);
    const expectedOldOid = current?.oid ?? '0'.repeat(oid.length);
    if (!updateDeliveryLockRef(primaryRoot, ['--no-deref', deliveryReceiptAuthorityRef(number), oid, expectedOldOid])) {
        fail(`PR #${number} delivery receipt authority could not be stored`);
    }
    const verified = readDeliveryReceiptAuthority(primaryRoot, number);
    if (!samePersistedDeliveryReceiptAuthority(verified, authority)) {
        fail(`PR #${number} delivery receipt authority could not be verified`);
    }
}

export function clearDeliveryReceiptAuthority(
    primaryRoot: string,
    number: number,
    expectedCurrent?: DeliveryReceiptAuthorityExpectation
): void {
    const ref = deliveryReceiptAuthorityRef(number);
    const current = readDeliveryReceiptAuthorityEntry(primaryRoot, number);
    if (
        expectedCurrent !== undefined &&
        !matchesDeliveryReceiptAuthorityExpectation(current?.authority, expectedCurrent)
    ) {
        fail(`PR #${number} delivery receipt authority could not be cleared`);
    }
    if (current === undefined) {
        return;
    }
    if (!updateDeliveryLockRef(primaryRoot, ['--no-deref', '-d', ref, current.oid])) {
        fail(`PR #${number} delivery receipt authority could not be cleared`);
    }
    if (readDeliveryReceiptAuthority(primaryRoot, number) !== undefined) {
        fail(`PR #${number} delivery receipt authority could not be verified`);
    }
}
