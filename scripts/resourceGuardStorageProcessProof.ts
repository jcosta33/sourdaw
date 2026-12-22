import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

import type { readStorageOwner } from './resourceGuardStorage.ts';
import { observeProcessIdentity, type ProcessRow, type ProcessTreeHost } from './resourceGuardProcessTree.ts';
import {
    storageReferenceState,
    type StorageProcessIdentity,
    type StorageRecoveryPorts,
} from './resourceGuardStorage.ts';

export type StorageIdentityState = 'alive' | 'dead' | 'unknown' | 'replaced';

export function storageIdentityState(
    identity: StorageProcessIdentity,
    report: ((reason: string) => void) | undefined,
    host: Pick<ProcessTreeHost, 'kill' | 'processStartedAt' | 'processStartedAtInherited'>
): StorageIdentityState {
    const observation = observeProcessIdentity(identity.pid, identity.startedAt, host);
    if (observation.state === 'absent') {
        return 'dead';
    }
    if (observation.state === 'reused') {
        return 'replaced';
    }
    // A readable matching start cannot turn a denied zero probe into liveness proof.
    if (observation.signalZero.state === 'unknown') {
        report?.(
            `session-identity-unknown:pid=${identity.pid}:status=probe-unavailable:errno=${observation.signalZero.errno ?? 'unknown'}`
        );
        return 'unknown';
    }
    if (observation.state === 'matching') {
        return 'alive';
    }
    report?.(`session-identity-unknown:pid=${identity.pid}:status=start-unavailable`);
    return 'unknown';
}

// A recovered owner's stored ticks remain the Linux bound. Only this same live
// supervisor may instead provide a current PID for the older-process excuse.
export function startTimeExcuseSupervisor(
    owner: StorageProcessIdentity,
    currentPid: number,
    hostPlatform: NodeJS.Platform,
    identityState: (identity: StorageProcessIdentity) => StorageIdentityState
): number | undefined {
    if (hostPlatform !== 'linux' || owner.pid !== currentPid) {
        return undefined;
    }
    return identityState(owner) === 'alive' ? currentPid : undefined;
}

export type StorageRecoveryHost = {
    platform: () => NodeJS.Platform;
    currentPid: number;
    identityState: (identity: StorageProcessIdentity, report?: (reason: string) => void) => StorageIdentityState;
    processCensus: (sessionToken: string) => { rows: ProcessRow[]; rawOutput?: string } | undefined;
    fileState: (
        tempDirectories: string[],
        ownedPids: number[],
        report: (reason: string) => void,
        supervisorPid?: number,
        ownerStartTicks?: number
    ) => 'alive' | 'dead' | 'unknown';
};

type StorageOwner = Parameters<StorageRecoveryPorts['sessionState']>[0];

function storageIdentityController(read: StorageRecoveryHost['identityState']) {
    // Engine/runtime state belongs to this proof controller, shared by its local
    // release and recovery ports. Only an exact, positively replaced binding retires.
    const retired = new Map<number, Set<string>>();
    const isReplaced = (identity: StorageProcessIdentity) =>
        retired.get(identity.pid)?.has(identity.startedAt) === true;
    return {
        isReplaced,
        observe: (identity: StorageProcessIdentity, report?: (reason: string) => void): StorageIdentityState => {
            if (isReplaced(identity)) {
                return 'replaced';
            }
            const state = read(identity, report);
            if (state === 'replaced') {
                const starts = retired.get(identity.pid) ?? new Set<string>();
                starts.add(identity.startedAt);
                retired.set(identity.pid, starts);
            }
            return state;
        },
    };
}

type IdentityController = ReturnType<typeof storageIdentityController>;

function trackedStorageIdentities(owner: StorageOwner): StorageProcessIdentity[] {
    const identities = Array.from(owner.tracked);
    if (owner.child !== undefined) {
        identities.push(owner.child);
    }
    return identities;
}

function hasOriginalChildGroup(owner: StorageOwner, rows: ProcessRow[], identities: IdentityController): boolean {
    const child = owner.child;
    if (child === undefined) {
        return false;
    }
    // Leader exit alone leaves the original group authoritative. A positive new
    // leader identity proves that the numeric group now belongs to a different run.
    const childState = identities.observe(child);
    return childState !== 'replaced' && rows.some((row) => row.processGroupId === child.pid);
}

function trackedStorageState(
    owner: StorageOwner,
    identities: IdentityController,
    report: (reason: string) => void
): 'alive' | 'unknown' | undefined {
    for (const identity of trackedStorageIdentities(owner)) {
        let reason: string | undefined;
        const state = identities.observe(identity, (value) => {
            reason = value;
        });
        if (state === 'dead' || state === 'replaced') {
            continue;
        }
        if (state === 'unknown') {
            report(reason ?? `session-identity-unknown:pid=${identity.pid}:status=unclassified`);
        }
        return state;
    }
    return undefined;
}

function storageSessionState(
    owner: StorageOwner,
    tempDirectory: string,
    currentTempDirectory: string,
    host: StorageRecoveryHost,
    identities: IdentityController,
    report: (reason: string) => void
): 'alive' | 'dead' | 'unknown' {
    if (host.platform() === 'win32' && owner.phase !== 'ready') {
        report('session-platform-unsupported');
        return 'unknown';
    }
    const census = host.processCensus(owner.token);
    if (census === undefined) {
        report('session-process-census-unavailable');
        return 'unknown';
    }
    if (host.platform() !== 'win32') {
        const rawOutput = census.rawOutput;
        const originalReference = storageReferenceState(rawOutput, tempDirectory);
        const currentReference = storageReferenceState(rawOutput, currentTempDirectory);
        if (originalReference === 'alive' || currentReference === 'alive') {
            return 'alive';
        }
        if (originalReference === 'unknown' || currentReference === 'unknown') {
            report('session-reference-unavailable');
            return 'unknown';
        }
    }
    if (census.rows.some((row) => row.sessionOwned) || hasOriginalChildGroup(owner, census.rows, identities)) {
        return 'alive';
    }
    const trackedState = trackedStorageState(owner, identities, report);
    if (trackedState !== undefined) {
        return trackedState;
    }
    if (host.platform() === 'win32') {
        return 'dead';
    }
    // This read determines whether the supervisor's numeric PID is still owned;
    // it cannot add a blocking session reason or broaden the original-ticks excuse.
    const ownerState = identities.observe(owner.owner);
    let supervisorPid: number | undefined;
    if (host.platform() === 'darwin' && owner.owner.pid === host.currentPid && ownerState === 'alive') {
        supervisorPid = host.currentPid;
    } else {
        supervisorPid = startTimeExcuseSupervisor(owner.owner, host.currentPid, host.platform(), () => ownerState);
    }
    const ownerStartTicks = host.platform() === 'linux' ? owner.owner.startTicks : undefined;
    const ownedIdentities = [owner.owner, ...trackedStorageIdentities(owner)];
    return host.fileState(
        [tempDirectory, currentTempDirectory],
        ownedIdentities.filter((identity) => !identities.isReplaced(identity)).map((identity) => identity.pid),
        report,
        supervisorPid,
        ownerStartTicks
    );
}

export function storageRecoveryPorts(
    report: (reason: string) => void,
    host: StorageRecoveryHost
): StorageRecoveryPorts {
    const identities = storageIdentityController(host.identityState);
    const ports: StorageRecoveryPorts = {
        identityState: (identity) => {
            const state = identities.observe(identity);
            // This proves only the recorded identity gone; deletion still needs session proof.
            return state === 'replaced' ? 'dead' : state;
        },
        sessionState: (owner, tempDirectory, currentTempDirectory = tempDirectory) =>
            storageSessionState(owner, tempDirectory, currentTempDirectory, host, identities, report),
        localReleaseAllowed: (owner, tempDirectory, currentTempDirectory) => {
            // Windows local cleanup retains its tracked-tree contract; crash
            // recovery still requires its own conservative session proof.
            if (host.platform() === 'win32') {
                return true;
            }
            return ports.sessionState(owner, tempDirectory, currentTempDirectory) === 'dead';
        },
    };
    return ports;
}

type GuardOwnershipPorts = {
    readStorageOwner: typeof readStorageOwner;
    resourceReservationRoot: (root: string) => string;
    reservationWithState: (path: string) => {
        token: string;
        pid: number;
        processToken?: string;
        processStartedAt: string;
        childPid?: number;
        childStartedAt?: string;
    };
    reservationStatePrefix: (path: string) => string;
    processStartedAt: (pid: number) => string | undefined;
    isSameProcess: (pid: number, startedAt: string) => boolean;
};
function readCargoProofReservation(
    ports: GuardOwnershipPorts,
    resourceRoot: string,
    sessionToken: string,
    processToken: string
): ReturnType<GuardOwnershipPorts['reservationWithState']> {
    const reservationPath = join(ports.resourceReservationRoot(resourceRoot), `${sessionToken}.json`);
    let record: ReturnType<GuardOwnershipPorts['reservationWithState']>;
    try {
        const reservationStat = lstatSync(reservationPath);
        if (!reservationStat.isFile() || reservationStat.isSymbolicLink() || reservationStat.nlink !== 1) {
            throw new Error('invalid reservation file');
        }
        record = ports.reservationWithState(reservationPath);
        const statePrefix = basename(ports.reservationStatePrefix(reservationPath));
        for (const name of readdirSync(dirname(reservationPath))) {
            if (!name.startsWith(statePrefix) || !name.endsWith('.json')) {
                continue;
            }
            const statePath = join(dirname(reservationPath), name);
            const stateStat = lstatSync(statePath);
            if (!stateStat.isFile() || stateStat.isSymbolicLink() || stateStat.nlink !== 1) {
                throw new Error('invalid reservation state file');
            }
            const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
            if (
                state === null ||
                typeof state !== 'object' ||
                Array.isArray(state) ||
                typeof state.recordedAt !== 'number' ||
                !Number.isFinite(state.recordedAt) ||
                state.processToken !== processToken ||
                (state.childPid !== undefined && state.childPid !== process.pid) ||
                (state.childStartedAt !== undefined &&
                    (typeof state.childStartedAt !== 'string' ||
                        state.childPid !== process.pid ||
                        ports.processStartedAt(process.pid) !== state.childStartedAt))
            ) {
                throw new Error('invalid reservation state');
            }
        }
    } catch {
        throw new Error('Cargo proof requires a live Guard reservation');
    }
    return record;
}

function assertCargoProofReservationIdentity(
    ports: GuardOwnershipPorts,
    record: ReturnType<GuardOwnershipPorts['reservationWithState']>,
    owner: NonNullable<ReturnType<GuardOwnershipPorts['readStorageOwner']>>,
    sessionToken: string,
    processToken: string
): void {
    const parentStart = ports.processStartedAt(process.ppid);
    const mismatch = [
        [record.token !== sessionToken, 'session token'],
        [record.pid !== owner.owner.pid, 'supervisor pid'],
        [record.processToken !== processToken, 'process token'],
        [
            typeof record.processStartedAt !== 'string' || record.processStartedAt !== owner.owner.startedAt,
            'recorded supervisor birth',
        ],
        [
            parentStart === undefined ||
                parentStart !== owner.owner.startedAt ||
                !ports.isSameProcess(process.ppid, parentStart),
            'live supervisor birth',
        ],
        [record.childPid !== undefined && record.childPid !== process.pid, 'child pid'],
        [
            record.childStartedAt !== undefined && ports.processStartedAt(process.pid) !== record.childStartedAt,
            'child birth',
        ],
    ].find(([failed]) => failed === true);
    if (mismatch !== undefined) {
        throw new Error(`Cargo proof reservation does not match its live Guard owner: ${mismatch[1]}`);
    }
}

export function verifyCargoProofGuardOwnership(ports: GuardOwnershipPorts): string {
    const sessionToken = process.env.SOURDAW_RESOURCE_SESSION;
    const processToken = process.env.SOURDAW_PROCESS_SESSION;
    const resourceRoot = process.env.SOURDAW_RESOURCE_ROOT;
    const tempRoot = process.env.TMPDIR;
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
    if (
        sessionToken === undefined ||
        !uuid.test(sessionToken) ||
        processToken === undefined ||
        !uuid.test(processToken) ||
        resourceRoot === undefined ||
        !isAbsolute(resourceRoot) ||
        tempRoot === undefined ||
        basename(tempRoot) !== 'tmp'
    ) {
        throw new Error('Cargo proof requires Guard-owned temporary storage and reservation');
    }
    try {
        if (realpathSync(tempRoot) !== tempRoot) {
            throw new Error('temporary storage is not canonical');
        }
    } catch {
        throw new Error('Cargo proof requires Guard-owned temporary storage and reservation');
    }
    let owner: ReturnType<GuardOwnershipPorts['readStorageOwner']>;
    try {
        owner = ports.readStorageOwner(dirname(tempRoot), processToken);
    } catch {
        throw new Error('Cargo proof requires valid Guard storage ownership');
    }
    if (
        owner === undefined ||
        owner.owner.pid !== process.ppid ||
        !['spawning', 'running'].includes(owner.phase) ||
        (owner.child !== undefined && owner.child.pid !== process.pid)
    ) {
        throw new Error('Cargo proof storage owner does not match this child');
    }
    const record = readCargoProofReservation(ports, resourceRoot, sessionToken, processToken);
    assertCargoProofReservationIdentity(ports, record, owner, sessionToken, processToken);
    return tempRoot;
}
