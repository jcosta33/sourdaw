import { ledgerMeasurementRefPair, staleLedgerMeasurementReason } from './lintLedgerCrossing.ts';
import { fail } from './prContract.ts';

import type { RemoteBranch } from './measurementRevisionHolders.ts';
import type { DeleteOutcome } from './pruneRemoteBranchesGithub.ts';

/** The reads and the guarded delete `branch:prune` needs to retire stale ledger-measurement branches. */
export type LedgerMeasurementPort = {
    deleteBranch: (branch: RemoteBranch) => DeleteOutcome;
    baseBranchTip: () => RemoteBranch;
    openPullRequestHeads: () => { heads: string[]; complete: boolean };
    liveLedgerMeasurementBranches: () => string[];
};

export function isLedgerMeasurementBranch(branch: RemoteBranch): boolean {
    return ledgerMeasurementRefPair(`refs/heads/${branch.name}`) !== undefined;
}

export type StaleLedgerBranch = { branch: RemoteBranch; reason: string };

/** The live run branches, or undefined when they cannot be read and every measurement branch stays. */
function readLiveLedgerBranches(port: LedgerMeasurementPort, log: (message: string) => void): Set<string> | undefined {
    try {
        return new Set(port.liveLedgerMeasurementBranches());
    } catch (error) {
        log(`live ledger measurement runs unreadable: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }
}

/**
 * Measurement branches belong to no pull request, so the spent rule never reaches them. One is
 * stale once no run of it is queued or in progress and either its head heads no open pull request
 * or it measured a main that is no longer current; an incomplete read keeps every one of them.
 */
export function planLedgerMeasurementBranches(
    branches: RemoteBranch[],
    port: LedgerMeasurementPort,
    log: (message: string) => void
): StaleLedgerBranch[] {
    if (branches.length === 0) {
        return [];
    }
    const open = port.openPullRequestHeads();
    const live = readLiveLedgerBranches(port, log);
    if (!open.complete || live === undefined) {
        log(`kept ${branches.length} ledger-measurement branches: open pull requests or live runs not fully listed`);
        return [];
    }
    const facts = { openHeads: new Set(open.heads), main: port.baseBranchTip().tip };
    const stale: StaleLedgerBranch[] = [];
    for (const branch of branches) {
        const pair = ledgerMeasurementRefPair(`refs/heads/${branch.name}`);
        if (pair === undefined) {
            continue;
        }
        const reason = staleLedgerMeasurementReason(pair, { ...facts, live: live.has(branch.name) });
        if (reason === undefined) {
            log(`kept ${branch.name}: ledger measurement still current or running`);
            continue;
        }
        log(`stale ${branch.name}: ${reason}`);
        stale.push({ branch, reason });
    }
    return stale;
}

/** Deletes stale measurement branches still not running at apply time; only family names are ever deleted. */
export function applyStaleLedgerBranches(
    stale: StaleLedgerBranch[],
    limit: number,
    port: LedgerMeasurementPort,
    log: (message: string) => void
): boolean {
    if (stale.length === 0) {
        return true;
    }
    const live = readLiveLedgerBranches(port, log);
    if (live === undefined) {
        log('kept every stale ledger-measurement branch: live runs not fully listed at re-check');
        return true;
    }
    for (const { branch } of stale.slice(0, limit)) {
        if (!isLedgerMeasurementBranch(branch)) {
            fail(`${branch.name} is not a ledger-measurement branch`);
        }
        if (live.has(branch.name)) {
            log(`kept ${branch.name}: a ledger measurement started at re-check`);
            continue;
        }
        try {
            const outcome = port.deleteBranch(branch);
            const detail = outcome === 'deleted' ? 'deleted as a stale ledger measurement' : outcome;
            log(`${branch.name}: ${detail}`);
        } catch (error) {
            log(`stopped ledger-measurement deletions: ${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    }
    return true;
}
