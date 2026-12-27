import type { ProcessRow, ProcessTreeHost, ProcessTreeState } from './resourceGuardProcessTree.ts';

type StoredStartComparison = 'match' | 'mismatch' | 'unavailable';
type StoredStartComparisonResult = {
    state: StoredStartComparison;
    inheritedStartedAt?: string;
};

const cLocaleStartTimePattern =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: [1-9]|[12]\d|3[01]) \d{2}:\d{2}:\d{2} \d{4}$/;

function isCLocaleStartTime(value: string): boolean {
    return cLocaleStartTimePattern.test(value);
}

// An unreadable legacy probe is not proof of replacement.
function compareStoredStartResult(
    host: Pick<ProcessTreeHost, 'processStartedAtInherited'>,
    pid: number,
    storedStartedAt: string,
    currentStartedAt: string | undefined
): StoredStartComparisonResult {
    if (currentStartedAt === storedStartedAt) {
        return { state: 'match' };
    }
    if (host.processStartedAtInherited === undefined) {
        return { state: currentStartedAt === undefined ? 'unavailable' : 'mismatch' };
    }
    const inheritedStartedAt = host.processStartedAtInherited(pid);
    if (inheritedStartedAt === storedStartedAt) {
        return { state: 'match', inheritedStartedAt };
    }
    if (currentStartedAt === undefined) {
        return { state: 'unavailable', inheritedStartedAt };
    }
    if (inheritedStartedAt === undefined) {
        return { state: isCLocaleStartTime(storedStartedAt) ? 'mismatch' : 'unavailable' };
    }
    return { state: 'mismatch', inheritedStartedAt };
}

export function compareStoredStart(
    host: Pick<ProcessTreeHost, 'processStartedAtInherited'>,
    pid: number,
    storedStartedAt: string,
    currentStartedAt: string | undefined
): StoredStartComparison {
    return compareStoredStartResult(host, pid, storedStartedAt, currentStartedAt).state;
}

function comparisonHasUnreadableEvidence(
    comparison: StoredStartComparisonResult,
    currentStartedAt: string | undefined
): boolean {
    if (comparison.state !== 'unavailable') {
        return false;
    }
    if (currentStartedAt !== undefined) {
        return true;
    }
    return comparison.inheritedStartedAt !== undefined;
}

export function rootTreeSignalAuthorized(
    pid: number,
    tree: ProcessTreeState,
    rows: ProcessRow[] | undefined,
    host: ProcessTreeHost
): boolean {
    if (tree.invalidated.has(pid)) {
        return false;
    }
    const rootStoredStart = tree.identities.get(pid);
    if (rootStoredStart === undefined) {
        return true;
    }
    const rootCurrentStart = host.processStartedAt(pid);
    const rootComparison = compareStoredStartResult(host, pid, rootStoredStart, rootCurrentStart);
    if (rootComparison.state === 'mismatch') {
        return false;
    }
    if (comparisonHasUnreadableEvidence(rootComparison, rootCurrentStart)) {
        return false;
    }
    const rootRowStartedAt = rows?.find((row) => row.pid === pid)?.startedAt;
    if (rootRowStartedAt === undefined || rootRowStartedAt === rootCurrentStart) {
        return true;
    }
    const rowComparison = compareStoredStartResult(host, pid, rootStoredStart, rootRowStartedAt);
    return rowComparison.state === 'match';
}
