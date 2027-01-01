import { parseGuardMonitorStop, type GuardOriginalEvidence } from '../guardFailureReceipt.ts';

import {
    errorMessage,
    retainedStorageDiagnostic,
    type GuardedCommandResult,
    type GuardStorage,
    type GuardStorageVerdict,
} from './contracts.ts';

export class OutputTail {
    private value = Buffer.alloc(0);
    private totalBytes = 0;
    private readonly limitBytes: number | undefined;

    public constructor(limitBytes?: number) {
        if (limitBytes !== undefined && !Number.isFinite(limitBytes)) {
            throw new Error('OutputTail limitBytes must be a finite byte count when provided');
        }
        this.limitBytes = limitBytes;
    }

    public append(chunk: Buffer): void {
        this.totalBytes += chunk.byteLength;
        if (this.limitBytes === undefined) {
            this.value = Buffer.concat([this.value, chunk]);
            return;
        }
        this.value = Buffer.concat([this.value, chunk]).subarray(-this.limitBytes);
    }

    public result(): { output: string; omittedBytes: number } {
        const text = this.value.toString('utf8');
        return {
            output: this.limitBytes === undefined ? text : text.trim(),
            omittedBytes: Math.max(0, this.totalBytes - this.value.byteLength),
        };
    }
}

const unavailableCleanupEvidence: GuardedCommandResult['cleanupEvidence'] = {
    phase: 'unavailable',
    run: null,
    process: 'not-started',
    storage: 'unavailable',
};

export function earlyGuardedResult(
    maxRssBytes: number,
    reason: NonNullable<GuardedCommandResult['reason']>,
    output: string,
    evidence: GuardedCommandResult['cleanupEvidence'] = unavailableCleanupEvidence
): GuardedCommandResult {
    return {
        code: null,
        signal: null,
        reason,
        output,
        omittedBytes: 0,
        peakRssBytes: 0,
        maxRssBytes,
        durationMs: 0,
        cleanupEvidence: evidence,
    };
}

export function guardCleanupEvidence(
    storage: GuardStorage,
    evidenceVerdict: GuardStorageVerdict | undefined,
    processState: GuardOriginalEvidence['process']
): Omit<GuardOriginalEvidence, 'reason'> {
    const evidence = storage.evidence();
    const owner = evidence.owner;
    let storageState: GuardOriginalEvidence['storage'] = 'unknown';
    if (evidence.removed) {
        storageState = 'removed';
    } else if (evidenceVerdict === 'alive') {
        storageState = 'held';
    }
    return {
        phase: owner.phase,
        run: { token: owner.token, supervisor: owner.owner, directoryIdentity: owner.directoryIdentity },
        process: processState,
        storage: storageState,
    };
}

export function rethrowWithRetainedStorage(error: unknown, cleaned: boolean): never {
    if (!cleaned) {
        throw new Error(`${errorMessage(error)}${retainedStorageDiagnostic}`, { cause: error });
    }
    throw error;
}

function formatTerminationDiagnostic(result: GuardedCommandResult): string {
    const t = result.termination;
    return `guard termination diagnostic: ${JSON.stringify({
        code: result.code === null ? 'none' : result.code,
        signal: result.signal ?? 'none',
        reason: result.reason ?? 'none',
        childCode: t === undefined ? 'unavailable' : (t.childCode ?? 'none'),
        childSignal: t === undefined ? 'unavailable' : (t.childSignal ?? 'none'),
        interruptedSignal: t === undefined ? 'unavailable' : (t.interruptedSignal ?? 'none'),
        parentPid: t === undefined ? 'unavailable' : t.parentPid,
        childPid: t === undefined ? 'unavailable' : (t.childPid ?? 'unavailable'),
        childStartedAt: t === undefined ? 'unavailable' : (t.childStartedAt ?? 'unavailable'),
        processGroup: t === undefined ? { status: 'unavailable' } : t.processGroup,
        monitorStop: result.reason === 'monitor' ? parseGuardMonitorStop(result.monitorStop) : undefined,
    })}`;
}

function retainedStorageWarning(label: string, result: GuardedCommandResult): string | undefined {
    if (result.retainedStorage === undefined) {
        return undefined;
    }
    return `${label}: warning: guard storage retained, not proved free (${result.retainedStorage.reason}): ${result.retainedStorage.path}`;
}

export function emitGuardedResult(label: string, result: GuardedCommandResult, showSuccessOutput = false): number {
    const peakMiB = Math.ceil(result.peakRssBytes / 1024 ** 2);
    const durationSeconds = (result.durationMs / 1000).toFixed(1);
    const succeeded = result.code === 0 && result.reason === undefined;
    const retainedWarning = retainedStorageWarning(label, result);
    if (succeeded) {
        if (showSuccessOutput && result.output !== '') {
            console.log(result.output);
        }
        console.log(`${label}: OK (${durationSeconds}s, peak ${peakMiB} MiB)`);
        if (retainedWarning !== undefined) {
            console.warn(retainedWarning);
        }
        return 0;
    }

    const outcome = result.reason ?? `exit ${result.code ?? result.signal ?? 'unknown'}`;
    console.error(`${label}: FAILED (${outcome}, ${durationSeconds}s, peak ${peakMiB} MiB)`);
    if (result.reason === 'memory') {
        const budgetMiB = Math.ceil(result.maxRssBytes / 1024 ** 2);
        console.error(
            `${label}: peak ${peakMiB} MiB exceeded the ${budgetMiB} MiB RSS budget; rerun with --max-rss-mib above the peak, or record a budget above it in scripts/resourceGuardBudgets.ts`
        );
    }
    if (result.reason !== undefined || result.signal !== null || result.code === null || result.code >= 128) {
        console.error(formatTerminationDiagnostic(result));
    }
    if (result.omittedBytes > 0) {
        console.error(`[${result.omittedBytes} earlier output bytes suppressed]`);
    }
    if (result.output !== '') {
        console.error(result.output);
    }
    if (retainedWarning !== undefined) {
        console.error(retainedWarning);
    }
    if (result.reason === 'signal') {
        return result.signal === 'SIGINT' ? 130 : 143;
    }
    return 1;
}
