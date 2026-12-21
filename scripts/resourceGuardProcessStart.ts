import type { ProcessRow, ProcessTreeHost, ProcessTreeState } from './resourceGuardProcessTree.ts';

type StoredStartComparison = 'match' | 'mismatch' | 'unavailable';
type StoredStartComparisonResult = {
    state: StoredStartComparison;
    inheritedStartedAt?: string;
};

const cLocaleStartTimePattern =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( [1-9]|[12]\d|3[01]) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const isoInstantPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;
const cLocaleMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function parseCLocaleStartTime(value: string): string | undefined {
    const match = cLocaleStartTimePattern.exec(value);
    if (match === null) {
        return undefined;
    }
    const month = cLocaleMonths.indexOf(match[1] ?? '');
    const day = Number(match[2]);
    const hour = Number(match[3]);
    const minute = Number(match[4]);
    const second = Number(match[5]);
    const year = Number(match[6]);
    if (month < 0 || year < 1000 || hour > 23 || minute > 59 || second > 59) {
        return undefined;
    }
    const instant = new Date(Date.UTC(year, month, day, hour, minute, second));
    if (
        instant.getUTCFullYear() !== year ||
        instant.getUTCMonth() !== month ||
        instant.getUTCDate() !== day ||
        instant.getUTCHours() !== hour ||
        instant.getUTCMinutes() !== minute ||
        instant.getUTCSeconds() !== second
    ) {
        return undefined;
    }
    return instant.toISOString();
}

function isValidCalendarInstant(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    second: number
): boolean {
    if (year < 1000 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
        return false;
    }
    const instant = Date.UTC(year, month - 1, day, hour, minute, second);
    const check = new Date(instant);
    return (
        check.getUTCFullYear() === year &&
        check.getUTCMonth() === month - 1 &&
        check.getUTCDate() === day &&
        check.getUTCHours() === hour &&
        check.getUTCMinutes() === minute &&
        check.getUTCSeconds() === second
    );
}

export function parseIsoInstantMicros(value: string): bigint | undefined {
    const match = isoInstantPattern.exec(value);
    if (match === null) {
        return undefined;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const fraction = (match[7] ?? '').padEnd(6, '0').slice(0, 6);
    const zone = match[8] ?? '';
    if (!isValidCalendarInstant(year, month, day, hour, minute, second)) {
        return undefined;
    }
    let offsetSeconds = 0;
    if (zone !== 'Z') {
        const offsetHours = Number(zone.slice(1, 3));
        const offsetMinutes = Number(zone.slice(4, 6));
        if (offsetHours > 23 || offsetMinutes > 59) {
            return undefined;
        }
        offsetSeconds = (zone.startsWith('-') ? -1 : 1) * (offsetHours * 3600 + offsetMinutes * 60);
    }
    const wholeSeconds = Date.UTC(year, month - 1, day, hour, minute, second) / 1000 - offsetSeconds;
    return BigInt(wholeSeconds) * 1_000_000n + BigInt(fraction);
}

// A persisted canonical instant is compared at microsecond resolution: a
// Windows CreationDate and its Get-Process round-trip carry sub-second
// precision, while POSIX lstart is whole-second ('.000Z'). Legacy lstart text
// depends on the locale that produced it, so only the inherited reader can
// confirm it.
function compareStoredStartResult(
    host: Pick<ProcessTreeHost, 'processStartedAtInherited'>,
    pid: number,
    storedStartedAt: string,
    currentStartedAt: string | undefined
): StoredStartComparisonResult {
    if (currentStartedAt === storedStartedAt) {
        return { state: 'match' };
    }
    const storedInstant = parseIsoInstantMicros(storedStartedAt);
    if (storedInstant !== undefined) {
        if (currentStartedAt === undefined) {
            return { state: 'unavailable' };
        }
        const currentInstant = parseIsoInstantMicros(currentStartedAt);
        if (currentInstant === undefined) {
            return { state: 'unavailable' };
        }
        if (storedInstant === currentInstant) {
            return { state: 'match' };
        }
        const inheritedStartedAt = host.processStartedAtInherited?.(pid);
        if (inheritedStartedAt === storedStartedAt) {
            return { state: 'match', inheritedStartedAt };
        }
        return { state: 'mismatch', inheritedStartedAt };
    }
    const inheritedStartedAt = host.processStartedAtInherited?.(pid);
    if (inheritedStartedAt === storedStartedAt) {
        return { state: 'match', inheritedStartedAt };
    }
    return { state: 'unavailable', inheritedStartedAt };
}

export function compareStoredStart(
    host: Pick<ProcessTreeHost, 'processStartedAtInherited'>,
    pid: number,
    storedStartedAt: string,
    currentStartedAt: string | undefined
): StoredStartComparison {
    return compareStoredStartResult(host, pid, storedStartedAt, currentStartedAt).state;
}

export type TrackedStartRead = {
    starts: Map<number, string | undefined>;
    anchors: Set<number>;
    unresolved: Set<number>;
};

export function readTrackedStarts(
    tracked: ReadonlyMap<number, string | undefined>,
    rows: ProcessRow[],
    host: ProcessTreeHost
): TrackedStartRead {
    const rowsByPid = new Map<number, ProcessRow>();
    const relevantPids = new Set<number>();
    for (const row of rows) {
        rowsByPid.set(row.pid, row);
        relevantPids.add(row.pid);
        relevantPids.add(row.parentPid);
    }
    const starts = new Map<number, string | undefined>();
    const anchors = new Set<number>();
    const unresolved = new Set<number>();
    for (const pid of tracked.keys()) {
        if (!relevantPids.has(pid)) {
            continue;
        }
        const storedStartedAt = tracked.get(pid);
        const currentStartedAt = rowsByPid.get(pid)?.startedAt ?? host.processStartedAt(pid);
        if (storedStartedAt === undefined) {
            starts.set(pid, undefined);
            unresolved.add(pid);
            continue;
        }
        const comparison = compareStoredStart(host, pid, storedStartedAt, currentStartedAt);
        if (comparison !== 'mismatch') {
            starts.set(pid, storedStartedAt);
            if (comparison === 'match') {
                anchors.add(pid);
            } else {
                unresolved.add(pid);
            }
        } else {
            starts.set(pid, currentStartedAt);
        }
    }
    return { starts, anchors, unresolved };
}

export function changedTrackedStarts(
    tracked: ReadonlyMap<number, string | undefined>,
    starts: ReadonlyMap<number, string | undefined>
): Map<number, string> {
    const changed = new Map<number, string>();
    for (const [pid, startedAt] of starts) {
        if (startedAt !== undefined && startedAt !== tracked.get(pid)) {
            changed.set(pid, startedAt);
        }
    }
    return changed;
}

export function addUnresolvedUncertainty(
    uncertain: Set<number>,
    unresolved: Iterable<number>,
    replaced: Set<number>
): void {
    for (const pid of unresolved) {
        if (!replaced.has(pid)) {
            uncertain.add(pid);
        }
    }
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
    if (!tree.identities.has(pid)) {
        return true;
    }
    const rootStoredStart = tree.identities.get(pid);
    if (rootStoredStart === undefined) {
        return false;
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
