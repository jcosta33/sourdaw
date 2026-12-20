export type ProcessRow = {
    pid: number;
    parentPid: number;
    processGroupId: number;
    rssBytes: number;
    // Start time from the same census observation as pid and parentPid, where the
    // platform census provides it. Windows rows omit it and fall back per PID.
    startedAt?: string;
    sessionOwned: boolean;
    command: string;
};

export type ProcessTreeSnapshot = {
    childPid?: number;
    childStartedAt?: string;
    trackedProcesses?: Array<{ pid: number; startedAt: string }>;
    invalidatedProcesses?: Array<{ pid: number; startedAt: string }>;
    pendingProcesses?: Array<{ pid: number; startedAt: string; replacementStartedAt?: string }>;
};

export type ProcessTreeHost = {
    platform: () => NodeJS.Platform;
    processTable: (sessionToken?: string) => ProcessRow[] | undefined;
    processStartedAt: (pid: number) => string | undefined;
    // Legacy locale-formatted start reader for token compatibility with
    // records made before LC_TIME was pinned to C.
    processStartedAtInherited?: (pid: number) => string | undefined;
    kill: typeof process.kill;
    terminateWindowsTree: (pid: number) => void;
};

// Engine/runtime state owned by one guarded command. Retired identity facts outlive
// an unreadable probe; only fresh independent ownership may bind a new identity.
export type ProcessTreeState = {
    identities: Map<number, string>;
    invalidated: Map<number, Set<string>>;
    pending: Map<number, { startedAt: string; replacementStartedAt?: string }>;
};

export function createProcessTreeState(
    identities = new Map<number, string>(),
    snapshot: Pick<ProcessTreeSnapshot, 'pendingProcesses' | 'childPid' | 'childStartedAt'> & {
        invalidatedProcesses?: Array<{ pid: number; startedAt?: string }>;
    } = {}
): ProcessTreeState {
    const tree: ProcessTreeState = { identities, invalidated: new Map(), pending: new Map() };
    for (const identity of snapshot.invalidatedProcesses ?? []) {
        const matchesBound = identities.get(identity.pid) === identity.startedAt;
        const matchesOriginalChild =
            snapshot.childPid === identity.pid && snapshot.childStartedAt === identity.startedAt;
        if (identity.startedAt !== undefined && (matchesBound || matchesOriginalChild)) {
            invalidateProcessIdentity(tree, identity.pid, identity.startedAt);
        }
    }
    for (const pending of snapshot.pendingProcesses ?? []) {
        if (identities.get(pending.pid) === pending.startedAt && processIdentityInvalidated(tree, pending.pid)) {
            tree.pending.set(pending.pid, {
                startedAt: pending.startedAt,
                replacementStartedAt: pending.replacementStartedAt,
            });
        }
    }
    return tree;
}

function invalidateProcessIdentity(tree: ProcessTreeState, pid: number, startedAt: string): void {
    const invalidated = tree.invalidated.get(pid) ?? new Set<string>();
    invalidated.add(startedAt);
    tree.invalidated.set(pid, invalidated);
}

function recordProcessReplacement(
    tree: ProcessTreeState,
    pid: number,
    startedAt: string,
    replacementStartedAt: string
) {
    invalidateProcessIdentity(tree, pid, startedAt);
    tree.pending.set(pid, { startedAt, replacementStartedAt });
}

function processIdentityInvalidated(tree: ProcessTreeState, pid: number): boolean {
    const startedAt = tree.identities.get(pid);
    return startedAt !== undefined && tree.invalidated.get(pid)?.has(startedAt) === true;
}

export function sampleProcessTree(
    rootPid: number,
    tree: ProcessTreeState,
    sessionToken: string,
    host: ProcessTreeHost
): number | undefined {
    const rows = host.processTable(sessionToken);
    if (rows === undefined) {
        return undefined;
    }
    return sampleProcessRows(rootPid, tree, rows, sessionToken, host).rssBytes;
}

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

function compareStoredStart(
    host: Pick<ProcessTreeHost, 'processStartedAtInherited'>,
    pid: number,
    storedStartedAt: string,
    currentStartedAt: string | undefined
): StoredStartComparison {
    return compareStoredStartResult(host, pid, storedStartedAt, currentStartedAt).state;
}

function readTrackedStarts(
    tracked: Map<number, string>,
    rows: ProcessRow[],
    host: ProcessTreeHost
): Map<number, string | undefined> {
    const rowsByPid = new Map<number, ProcessRow>();
    const relevantPids = new Set<number>();
    for (const row of rows) {
        rowsByPid.set(row.pid, row);
        relevantPids.add(row.pid);
        relevantPids.add(row.parentPid);
    }
    const starts = new Map<number, string | undefined>();
    for (const pid of tracked.keys()) {
        if (!relevantPids.has(pid)) {
            continue;
        }
        const storedStartedAt = tracked.get(pid);
        const currentStartedAt = rowsByPid.get(pid)?.startedAt ?? host.processStartedAt(pid);
        if (
            storedStartedAt !== undefined &&
            compareStoredStart(host, pid, storedStartedAt, currentStartedAt) !== 'mismatch'
        ) {
            starts.set(pid, storedStartedAt);
        } else {
            starts.set(pid, currentStartedAt);
        }
    }
    return starts;
}

function changedTrackedStarts(tracked: Map<number, string>, starts: Map<number, string | undefined>) {
    const changed = new Map<number, string>();
    for (const [pid, startedAt] of starts) {
        if (startedAt !== undefined && startedAt !== tracked.get(pid)) {
            changed.set(pid, startedAt);
        }
    }
    return changed;
}

function selectProcessRows(rows: ProcessRow[], seeds: number[], blocked: Set<number>): Set<number> {
    const selected = new Set<number>([
        ...seeds.filter((pid) => !blocked.has(pid)),
        ...rows.filter((row) => row.sessionOwned && !blocked.has(row.pid)).map((row) => row.pid),
    ]);
    let changed = true;
    while (changed) {
        changed = false;
        for (const row of rows) {
            if (!selected.has(row.pid) && !blocked.has(row.pid) && selected.has(row.parentPid)) {
                selected.add(row.pid);
                changed = true;
            }
        }
    }
    return selected;
}

type ProcessTreeSample = {
    rssBytes: number | undefined;
    selected: Set<number>;
    rows: ProcessRow[];
    replaced: Set<number>;
    uncertain: Set<number>;
    censusAvailable: boolean;
};

function observeProcessReplacements(tree: ProcessTreeState, rows: ProcessRow[], host: ProcessTreeHost) {
    const tracked = tree.identities;
    const replacements = changedTrackedStarts(tracked, readTrackedStarts(tracked, rows, host));
    for (const [pid, pending] of tree.pending) {
        if (tracked.get(pid) === pending.startedAt) {
            const currentStart = host.processStartedAt(pid);
            const comparison = compareStoredStart(host, pid, pending.startedAt, currentStart);
            if (comparison === 'mismatch' && currentStart !== undefined) {
                replacements.set(pid, currentStart);
            } else if (currentStart === undefined && probeProcess(pid, host).state === 'absent') {
                tree.pending.delete(pid);
            }
        } else {
            tree.pending.delete(pid);
        }
    }
    for (const [pid, replacementStartedAt] of replacements) {
        const startedAt = tracked.get(pid);
        if (startedAt !== undefined) {
            recordProcessReplacement(tree, pid, startedAt, replacementStartedAt);
        }
    }
    return replacements;
}

function recheckOwnershipAnchors(
    tree: ProcessTreeState,
    freshStarts: Map<number, string | undefined>,
    replaced: Set<number>,
    verified: Map<number, string>,
    uncertain: Set<number>,
    host: ProcessTreeHost
) {
    const tracked = tree.identities;
    const anchors = new Set<number>();
    const authorityBlocked = new Set<number>();
    for (const [pid, startedAt] of freshStarts) {
        if (startedAt === undefined || (replaced.has(pid) && !verified.has(pid))) {
            authorityBlocked.add(pid);
        }
        if (startedAt !== undefined && startedAt === tracked.get(pid)) {
            // Check the parent anchors after candidate checks, which may themselves
            // observe a parent replacement. Unknown anchors cannot grant readmission.
            const currentStart = host.processStartedAt(pid);
            const comparison = compareStoredStart(host, pid, startedAt, currentStart);
            if (comparison === 'match') {
                anchors.add(pid);
            } else {
                authorityBlocked.add(pid);
                uncertain.add(pid);
                if (comparison === 'mismatch' && currentStart !== undefined) {
                    replaced.add(pid);
                    recordProcessReplacement(tree, pid, startedAt, currentStart);
                }
            }
        }
    }
    return { anchors, authorityBlocked };
}

function readmitFreshReplacements(
    rootPid: number,
    tree: ProcessTreeState,
    freshRows: ProcessRow[],
    replacements: Map<number, string>,
    replaced: Set<number>,
    uncertain: Set<number>,
    admitted: Map<number, string>,
    host: ProcessTreeHost
): void {
    const tracked = tree.identities;
    const freshStarts = readTrackedStarts(tracked, freshRows, host);
    for (const pid of replacements.keys()) {
        if (!freshStarts.has(pid)) {
            freshStarts.set(pid, host.processStartedAt(pid));
        }
    }
    for (const pid of changedTrackedStarts(tracked, freshStarts).keys()) {
        replaced.add(pid);
        const startedAt = tracked.get(pid);
        const replacementStartedAt = freshStarts.get(pid);
        if (startedAt !== undefined && replacementStartedAt !== undefined) {
            recordProcessReplacement(tree, pid, startedAt, replacementStartedAt);
        }
        if (!replacements.has(pid)) {
            uncertain.add(pid);
        }
    }
    const verified = new Map<number, string>();
    for (const [pid, startedAt] of replacements) {
        const currentStart = host.processStartedAt(pid);
        if (freshStarts.get(pid) === startedAt && compareStoredStart(host, pid, startedAt, currentStart) === 'match') {
            verified.set(pid, startedAt);
        } else {
            uncertain.add(pid);
        }
    }
    const { anchors, authorityBlocked } = recheckOwnershipAnchors(
        tree,
        freshStarts,
        replaced,
        verified,
        uncertain,
        host
    );
    const seeds = [rootPid, ...tracked.keys()].filter((pid) => !replaced.has(pid));
    const potential = selectProcessRows(freshRows, seeds, new Set());
    const authority = selectProcessRows(freshRows, [...anchors], authorityBlocked);
    for (const [pid, startedAt] of replacements) {
        if (verified.has(pid) && !uncertain.has(pid) && authority.has(pid)) {
            admitted.set(pid, startedAt);
        } else if (potential.has(pid)) {
            uncertain.add(pid);
        }
        if (!uncertain.has(pid)) {
            tree.pending.delete(pid);
        }
    }
}

function sampleProcessRows(
    rootPid: number,
    tree: ProcessTreeState,
    rows: ProcessRow[],
    sessionToken: string,
    host: ProcessTreeHost
): ProcessTreeSample {
    const tracked = tree.identities;
    const replacements = observeProcessReplacements(tree, rows, host);
    const replaced = new Set(Array.from(tracked.keys()).filter((pid) => processIdentityInvalidated(tree, pid)));
    const possible = selectProcessRows(
        rows,
        [rootPid, ...tracked.keys()].filter((pid) => !replaced.has(pid)),
        new Set()
    );
    for (const pid of replaced) {
        const startedAt = tracked.get(pid);
        if (startedAt !== undefined && !replacements.has(pid) && possible.has(pid)) {
            tree.pending.set(pid, { startedAt, replacementStartedAt: tree.pending.get(pid)?.replacementStartedAt });
        }
    }
    const uncertain = new Set<number>();
    const admitted = new Map<number, string>();
    let currentRows = rows;
    let censusAvailable = true;
    if (replacements.size > 0) {
        // A replacement may have changed after the first census. Its new identity needs
        // independent ownership observed afterwards; this remains a best-effort OS proof.
        const freshRows = host.processTable(sessionToken);
        if (freshRows === undefined) {
            censusAvailable = false;
            for (const pid of replaced) {
                uncertain.add(pid);
            }
        } else {
            currentRows = freshRows;
            readmitFreshReplacements(rootPid, tree, freshRows, replacements, replaced, uncertain, admitted, host);
        }
    }
    for (const pid of tree.pending.keys()) {
        uncertain.add(pid);
    }
    const blocked = new Set(Array.from(replaced).filter((pid) => !admitted.has(pid)));
    const seeds = [rootPid, ...tracked.keys()].filter((pid) => !replaced.has(pid));
    const selected = selectProcessRows(currentRows, seeds, blocked);
    let rssBytes = 0;
    for (const row of currentRows) {
        if (!selected.has(row.pid)) {
            continue;
        }
        rssBytes += row.rssBytes;
        const replacementStart = admitted.get(row.pid);
        if (replacementStart !== undefined) {
            tracked.set(row.pid, replacementStart);
        } else if (!tracked.has(row.pid)) {
            const startedAt = row.startedAt ?? host.processStartedAt(row.pid);
            if (startedAt !== undefined) {
                tracked.set(row.pid, startedAt);
            }
        }
    }
    return {
        rssBytes: uncertain.size === 0 ? rssBytes : undefined,
        selected,
        rows: currentRows,
        replaced,
        uncertain,
        censusAvailable,
    };
}

function processIdentityReplaced(pid: number, tracked: Map<number, string>, host: ProcessTreeHost): boolean {
    const storedStart = tracked.get(pid);
    if (storedStart === undefined) {
        return false;
    }
    const currentStart = host.processStartedAt(pid);
    return compareStoredStart(host, pid, storedStart, currentStart) === 'mismatch';
}

export function isSameProcess(pid: number, startedAt: string | undefined, host: ProcessTreeHost): boolean {
    const observation = observeProcessIdentity(pid, startedAt, host);
    return observation.state !== 'absent' && observation.state !== 'reused';
}

type ProcessProbe = { state: 'present' | 'absent' | 'unknown'; errno?: string };

type ProcessIdentityObservation = {
    pid: number;
    storedStartedAt: string | undefined;
    currentStartedAt: string | undefined;
    state: 'matching' | 'reused' | 'absent' | 'unknown';
    signalZero: ProcessProbe;
};

export function processIsGone(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return processSignalErrno(error) === 'ESRCH';
    }
}

export function processSignalErrno(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : 'unknown';
    }
    return 'unknown';
}

function probeProcess(pid: number, host: Pick<ProcessTreeHost, 'kill'>): ProcessProbe {
    try {
        host.kill(pid, 0);
        return { state: 'present' };
    } catch (error) {
        const errno = processSignalErrno(error);
        return { state: errno === 'ESRCH' ? 'absent' : 'unknown', errno };
    }
}

export function observeProcessIdentity(
    pid: number,
    storedStartedAt: string | undefined,
    host: Pick<ProcessTreeHost, 'kill' | 'processStartedAt' | 'processStartedAtInherited'>
): ProcessIdentityObservation {
    const signalZero = probeProcess(pid, host);
    const currentStartedAt = signalZero.state === 'absent' ? undefined : host.processStartedAt(pid);
    let state: ProcessIdentityObservation['state'] = 'unknown';
    if (signalZero.state === 'absent') {
        state = 'absent';
    } else if (storedStartedAt !== undefined) {
        const comparison = compareStoredStart(host, pid, storedStartedAt, currentStartedAt);
        if (comparison === 'match') {
            state = 'matching';
        } else if (comparison === 'mismatch') {
            state = 'reused';
        }
    }
    return { pid, storedStartedAt, currentStartedAt, state, signalZero };
}

export function terminateProcessTree(
    pid: number,
    signal: NodeJS.Signals,
    tree: ProcessTreeState,
    sessionToken: string,
    host: ProcessTreeHost
): void {
    const tracked = tree.identities;
    const rows = host.processTable(sessionToken);
    const sampled = rows === undefined ? undefined : sampleProcessRows(pid, tree, rows, sessionToken, host);
    const rootStoredStart = tracked.get(pid);
    const rootRowStartedAt = sampled?.rows.find((row) => row.pid === pid)?.startedAt;
    const rootCurrentStart = rootStoredStart === undefined ? undefined : host.processStartedAt(pid);
    const rootComparisonResult =
        rootStoredStart === undefined
            ? undefined
            : compareStoredStartResult(host, pid, rootStoredStart, rootCurrentStart);
    const rootRowComparisonResult =
        rootStoredStart === undefined || rootRowStartedAt === undefined || rootRowStartedAt === rootCurrentStart
            ? rootComparisonResult
            : compareStoredStartResult(host, pid, rootStoredStart, rootRowStartedAt);
    const rootComparison = rootComparisonResult?.state;
    const rootRowComparison = rootRowComparisonResult?.state;
    const rootReplaced = tree.invalidated.has(pid) || rootComparison === 'mismatch' || rootRowComparison === 'mismatch';
    const rootUnreadableWithEvidence =
        (rootComparison === 'unavailable' &&
            (rootCurrentStart !== undefined || rootComparisonResult?.inheritedStartedAt !== undefined)) ||
        (rootRowComparison === 'unavailable' &&
            (rootRowStartedAt !== undefined || rootRowComparisonResult?.inheritedStartedAt !== undefined));
    const rootTreeSignalAuthorized = !rootReplaced && !rootUnreadableWithEvidence;
    if (host.platform() === 'win32' && rootTreeSignalAuthorized) {
        host.terminateWindowsTree(pid);
        return;
    }
    if (host.platform() !== 'win32' && rootTreeSignalAuthorized) {
        try {
            host.kill(-pid, signal);
        } catch {
            // The process may exit between the last sample and the signal.
        }
    }
    for (const [trackedPid, startedAt] of [...tracked.entries()].reverse()) {
        if (sampled?.uncertain.has(trackedPid) || processIdentityInvalidated(tree, trackedPid)) {
            continue;
        }
        const currentStart = host.processStartedAt(trackedPid);
        if (compareStoredStart(host, trackedPid, startedAt, currentStart) !== 'match') {
            continue;
        }
        try {
            host.kill(trackedPid, signal);
        } catch {
            // The process may exit between identity verification and the signal.
        }
    }
}

function trackedProcessAlive(
    tree: ProcessTreeState,
    host: ProcessTreeHost,
    processGroupProbe: ProcessTreeObservation['processGroupProbe'],
    report?: (observation: ProcessTreeObservation) => void
): boolean {
    const tracked = tree.identities;
    for (const [trackedPid, startedAt] of tracked) {
        if (processIdentityInvalidated(tree, trackedPid)) {
            continue;
        }
        const blockingTracked = observeProcessIdentity(trackedPid, startedAt, host);
        if (blockingTracked.state === 'reused' && blockingTracked.currentStartedAt !== undefined) {
            recordProcessReplacement(tree, trackedPid, startedAt, blockingTracked.currentStartedAt);
            report?.({ census: 'available', processGroupProbe, blockedBy: 'ownership', ownedPid: trackedPid });
            return true;
        }
        if (blockingTracked.state !== 'absent' && blockingTracked.state !== 'reused') {
            report?.({ census: 'available', processGroupProbe, blockedBy: 'tracked-process', blockingTracked });
            return true;
        }
    }
    return false;
}

export function processTreeAlive(
    pid: number,
    tree: ProcessTreeState,
    sessionToken: string,
    host: ProcessTreeHost,
    report?: (observation: ProcessTreeObservation) => void
): boolean {
    const tracked = tree.identities;
    const rows = host.processTable(sessionToken);
    if (rows === undefined) {
        report?.({ census: 'unavailable', processGroupProbe: { state: 'unobserved' }, blockedBy: 'census' });
        return true;
    }
    const sampled = sampleProcessRows(pid, tree, rows, sessionToken, host);
    const uncertainPid = sampled.uncertain.values().next().value;
    if (uncertainPid !== undefined) {
        report?.({
            census: sampled.censusAvailable ? 'available' : 'unavailable',
            processGroupProbe: { state: 'unobserved' },
            blockedBy: 'ownership',
            ownedPid: uncertainPid,
            blockingTracked: observeProcessIdentity(uncertainPid, tracked.get(uncertainPid), host),
        });
        return true;
    }
    let processGroupProbe: ProcessTreeObservation['processGroupProbe'] = { state: 'unsupported' };
    // POSIX reserves a process ID while the group with that ID exists. Only positive
    // leader replacement proves the original group ended; a missing leader does not.
    if (host.platform() !== 'win32' && !tree.invalidated.has(pid) && !processIdentityReplaced(pid, tracked, host)) {
        processGroupProbe = probeProcess(-pid, host);
        if (processGroupProbe.state !== 'absent') {
            report?.({ census: 'available', processGroupProbe, blockedBy: 'process-group' });
            return true;
        }
    } else if (host.platform() !== 'win32') {
        processGroupProbe = { state: 'reused-root' };
    }
    const sessionProcess = sampled.rows.find((row) => row.sessionOwned && sampled.selected.has(row.pid));
    if (sessionProcess !== undefined) {
        report?.({
            census: 'available',
            processGroupProbe,
            blockedBy: 'session-token',
            sessionPid: sessionProcess.pid,
        });
        return true;
    }
    const untrackedProcess = sampled.rows.find((row) => sampled.selected.has(row.pid) && !tracked.has(row.pid));
    if (untrackedProcess !== undefined) {
        report?.({
            census: 'available',
            processGroupProbe,
            blockedBy: 'owned-process',
            ownedPid: untrackedProcess.pid,
        });
        return true;
    }
    if (trackedProcessAlive(tree, host, processGroupProbe, report)) {
        return true;
    }
    report?.({ census: 'available', processGroupProbe, blockedBy: 'none' });
    return false;
}

export type ProcessTreeObservation = {
    census: 'available' | 'unavailable';
    processGroupProbe: ProcessProbe | { state: 'unobserved' | 'unsupported' | 'reused-root' };
    blockedBy:
        'census' | 'process-group' | 'session-token' | 'owned-process' | 'tracked-process' | 'ownership' | 'none';
    sessionPid?: number;
    ownedPid?: number;
    blockingTracked?: ProcessIdentityObservation;
};

export function boundedProcessTreeObservation(observation: ProcessTreeObservation | undefined) {
    if (observation?.blockingTracked === undefined) {
        return observation;
    }
    return {
        ...observation,
        blockingTracked: {
            ...observation.blockingTracked,
            storedStartedAt: observation.blockingTracked.storedStartedAt?.slice(0, 64),
            currentStartedAt: observation.blockingTracked.currentStartedAt?.slice(0, 64),
        },
    };
}

export async function waitForProcessTreeExit(
    pid: number,
    tree: ProcessTreeState,
    sessionToken: string,
    timeoutMs: number,
    host: ProcessTreeHost,
    report?: (observation: ProcessTreeObservation) => void
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let observation: ProcessTreeObservation | undefined;
    const captureObservation = (current: ProcessTreeObservation) => {
        observation = current;
    };
    while (processTreeAlive(pid, tree, sessionToken, host, captureObservation)) {
        if (Date.now() >= deadline) {
            return !processTreeAlive(pid, tree, sessionToken, host, report);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (observation !== undefined) {
        report?.(observation);
    }
    return true;
}
