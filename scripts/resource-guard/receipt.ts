import {
    linkSync,
    readdirSync,
    rmSync,
} from 'node:fs';
import { join } from 'node:path';

import {
    GUARD_FAILURES_DIR,
    guardFailureReceiptPath,
    readReceiptSnapshot,
    sameReceiptSnapshot,
    type GuardFailureReceipt,
    type GuardReceiptSnapshot,
} from '../guardFailureReceipt.ts';
import {
    errorMessage,
    isFileSystemError,
} from './contracts.ts';

export type RecoverGuardFailureReceiptPorts = {
    readdirSync?: typeof readdirSync;
    linkSync?: typeof linkSync;
    rmSync?: typeof rmSync;
};

export type RecoveredGuardFailureReceipt = {
    snapshot?: GuardReceiptSnapshot;
    adoptedFromClaimPath?: string;
};

function adoptedReceiptResult(
    receiptPath: string,
    claimedSnapshot: GuardReceiptSnapshot,
    claimPath: string
): RecoveredGuardFailureReceipt {
    const snapshot = readReceiptSnapshot(receiptPath);
    if (snapshot === undefined || !sameReceiptSnapshot(snapshot, claimedSnapshot)) {
        throw new Error('adopted guard-failure receipt changed during inspection');
    }
    return { snapshot, adoptedFromClaimPath: claimPath };
}

function listGuardFailureReceiptClaimPaths(
    receiptsDir: string,
    laneName: string,
    list: typeof readdirSync
): string[] {
    let entries: string[];
    try {
        entries = list(receiptsDir);
    } catch (error) {
        if (isFileSystemError(error, 'ENOENT')) {
            return [];
        }
        throw error;
    }
    const prefix = `${laneName}.json.claim-`;
    const matching = entries.filter((name) => name.startsWith(prefix));
    matching.sort();
    return matching.map((name) => join(receiptsDir, name));
}

export function readGuardFailureReceiptAdoptingOrphans(
    primaryRoot: string,
    laneName: string,
    ports: RecoverGuardFailureReceiptPorts = {}
): RecoveredGuardFailureReceipt {
    const canonical = readReceiptSnapshot(guardFailureReceiptPath(primaryRoot, laneName));
    if (canonical !== undefined) {
        return { snapshot: canonical };
    }

    const list = ports.readdirSync ?? readdirSync;
    const link = ports.linkSync ?? linkSync;
    const remove = ports.rmSync ?? rmSync;
    const claimPaths = listGuardFailureReceiptClaimPaths(join(primaryRoot, GUARD_FAILURES_DIR), laneName, list);
    if (claimPaths.length === 0) {
        return {};
    }
    if (claimPaths.length > 1) {
        throw new Error(
            `multiple orphaned guard-failure receipt claims for lane ${laneName} (${claimPaths.join(', ')}); refusing to pick one`
        );
    }
    const claimPath = claimPaths[0];
    if (claimPath === undefined) {
        throw new Error(`expected exactly one orphaned guard-failure receipt claim for lane ${laneName}`);
    }

    let claimed: GuardFailureReceipt;
    let claimedSnapshot: GuardReceiptSnapshot;
    try {
        const snapshot = readReceiptSnapshot(claimPath);
        if (snapshot === undefined) {
            throw new Error('claim disappeared');
        }
        claimedSnapshot = snapshot;
        claimed = snapshot.receipt;
    } catch (error) {
        throw new Error(
            `orphaned guard-failure receipt claim for lane ${laneName} at ${claimPath} does not hold this lane's receipt (${errorMessage(error)}); refusing to drop or adopt it`,
            { cause: error }
        );
    }
    if (claimed.lane !== laneName) {
        throw new Error(
            `orphaned guard-failure receipt claim for lane ${laneName} at ${claimPath} records lane ${claimed.lane}; refusing to drop or adopt it`
        );
    }

    const receiptPath = guardFailureReceiptPath(primaryRoot, laneName);
    try {
        link(claimPath, receiptPath);
    } catch (error) {
        if (!isFileSystemError(error, 'EEXIST')) {
            throw new Error(
                `could not restore the orphaned guard-failure receipt claim for lane ${laneName} from ${claimPath}: ${errorMessage(error)}`,
                { cause: error }
            );
        }
        try {
            remove(claimPath);
        } catch (removeError) {
            if (!isFileSystemError(removeError, 'ENOENT')) {
                // A leftover claim file is harmless while the canonical receipt is intact.
                return { snapshot: readReceiptSnapshot(receiptPath) };
            }
        }
        return { snapshot: readReceiptSnapshot(receiptPath) };
    }
    try {
        remove(claimPath);
    } catch (removeError) {
        if (!isFileSystemError(removeError, 'ENOENT')) {
            // The canonical receipt holds the claimed bytes through the hard link.
            return adoptedReceiptResult(receiptPath, claimedSnapshot, claimPath);
        }
    }
    return adoptedReceiptResult(receiptPath, claimedSnapshot, claimPath);
}
