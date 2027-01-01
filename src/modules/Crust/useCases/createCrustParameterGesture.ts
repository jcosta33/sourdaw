import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { clampDeviceParameterValue, getPluginById, setDeviceParameter } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { createDeviceAutomationTargetId } from '#/utils/automationDeviceTarget';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../models/CrustPatch';
import { setCrustParam } from '../stores/crustStore';

import { paramBatcher } from './crustParamBridge/helpers';
import { hydrateCrustPatchFromProject } from './crustParamBridge/hydrateCrustPatchFromProject';

type Key = keyof CrustPatch;
type Gesture = {
    token: number;
    deviceId: string;
    trackId: string;
    key: Key;
    deviceIds: string[];
    frozen: boolean | undefined;
    present: boolean;
    value: number | undefined;
    defaultValue: number;
    recordingEligible: boolean;
    root: string;
    project: ReturnType<typeof captureProjectTransitionAuthority>;
    runtime: ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority>;
    recording: ReturnType<typeof captureTouchAutomationRecordingAuthority>;
    preview?: number;
    cancelled: boolean;
    reacquirable?: boolean;
    committed: boolean;
    supersededByPreset?: boolean;
    pending?: Promise<void>;
    settled: boolean;
};
type Scope = { deviceId: string; sequence: number; disposed: boolean; gestures: Map<Key, Gesture> };

const mountedScopes = new Set<Scope>();
const stagedPresets = new Map<object, { deviceId: string; ownsProjection: () => boolean }>();

export const crustPresetPreviewAuthority = {
    hasPreview(deviceId: string, key: Key): boolean {
        for (const scope of mountedScopes) {
            const gesture = scope.gestures.get(key);
            if (
                scope.deviceId === deviceId &&
                gesture &&
                !gesture.settled &&
                gesture.preview !== undefined &&
                current(scope, gesture)
            ) {
                return true;
            }
        }
        return false;
    },
    stage(action: object, deviceId: string, ownsProjection: () => boolean): void {
        stagedPresets.set(action, { deviceId, ownsProjection });
    },
    release(action: object): void {
        stagedPresets.delete(action);
    },
    discard(deviceId: string): void {
        for (const scope of mountedScopes) {
            if (scope.deviceId !== deviceId) {
                continue;
            }
            for (const gesture of scope.gestures.values()) {
                if (gesture.settled) {
                    continue;
                }
                gesture.cancelled = true;
                gesture.supersededByPreset = true;
                if (!gesture.pending) {
                    const failure = retire(scope, gesture, false);
                    if (failure) {
                        notifySettlementFailure(failure.errors, 'Crust preview cleanup failed');
                    }
                }
            }
        }
    },
};

function readTarget(gesture: Gesture, baseline = true) {
    if (!gesture.project.isCurrent() || captureProjectRootIdentity() !== gesture.root) {
        return undefined;
    }
    const target = resolveEligibleDeviceWriteTarget(gesture.deviceId);
    const owner = trackStore.value?.tracks.find((track) => track.id === gesture.trackId);
    const device = owner?.devices.find((candidate) => candidate.id === gesture.deviceId);
    if (
        target.status !== 'eligible' ||
        target.trackId !== gesture.trackId ||
        !owner ||
        device?.type !== 'crust' ||
        owner.devices.length !== gesture.deviceIds.length ||
        owner.devices.some((candidate, index) => candidate.id !== gesture.deviceIds[index])
    ) {
        return undefined;
    }
    if (
        baseline &&
        (owner.frozen !== gesture.frozen ||
            Object.hasOwn(device.parameterValues, gesture.key) !== gesture.present ||
            (gesture.present && device.parameterValues[gesture.key] !== gesture.value))
    ) {
        return undefined;
    }
    return device;
}

function hydrate(scope: Scope): void {
    const previews = new Map<Key, number>();
    for (const gesture of scope.gestures.values()) {
        if (current(scope, gesture) && gesture.runtime.canCommit() && gesture.preview !== undefined) {
            previews.set(gesture.key, gesture.preview);
        }
    }
    if (previews.size === 0) {
        hydrateCrustPatchFromProject(scope.deviceId);
    } else {
        hydrateCrustPatchFromProject(scope.deviceId, previews);
    }
}

function restorePreview(scope: Scope, gesture: Gesture): void {
    const device = readTarget(gesture, false);
    if (!device) {
        return;
    }
    const value = device.parameterValues[gesture.key] ?? gesture.defaultValue;
    try {
        if (
            gesture.preview !== undefined &&
            gesture.preview !== value &&
            gesture.runtime.isCurrent() &&
            gesture.runtime.canCommit()
        ) {
            setDeviceParameter(gesture.deviceId, gesture.key, value, {
                transient: true,
                automationRecordingPolicy: 'suppressed',
            });
        }
    } finally {
        hydrate(scope);
    }
}

type SettlementFailure = { errors: unknown[] };

function failureDetail(error: unknown, fallback: string): string {
    return error instanceof Error ? error.message : fallback;
}

function retire(
    scope: Scope,
    gesture: Gesture,
    restore: boolean,
    flushRecording = false
): SettlementFailure | undefined {
    if (restore) {
        gesture.cancelled = true;
    }
    gesture.settled = true;
    const errors: unknown[] = [];
    try {
        if (flushRecording && !gesture.supersededByPreset) {
            gesture.recording.release();
        } else {
            gesture.recording.discard();
        }
    } catch (error) {
        errors.push(error);
    }
    try {
        if (restore && !gesture.supersededByPreset) {
            restorePreview(scope, gesture);
        }
    } catch (error) {
        errors.push(error);
    } finally {
        try {
            gesture.runtime.release();
        } catch (error) {
            errors.push(error);
        }
    }
    return errors.length > 0 ? { errors } : undefined;
}

function collectCancellation(scope: Scope, gesture: Gesture, reacquirable = false): SettlementFailure | undefined {
    if (gesture.cancelled) {
        gesture.reacquirable ||= reacquirable;
        return undefined;
    }
    gesture.cancelled = true;
    gesture.reacquirable = reacquirable;
    if (gesture.pending) {
        // The terminal commit is still flushing its storage transaction;
        // finishCommit settles the gesture exactly once.
        return undefined;
    }
    return retire(scope, gesture, !gesture.committed);
}

function cancel(scope: Scope, gesture: Gesture, reacquirable = false): void {
    try {
        const failure = collectCancellation(scope, gesture, reacquirable);
        if (failure) {
            notifySettlementFailure(failure.errors, 'Crust preview restoration failed');
        }
    } catch (error) {
        notifySettlementFailure([error], 'Crust preview restoration failed');
    }
}

function isOutputBitDepth(value: number): value is CrustPatch['outputBitDepth'] {
    return value === 16 || value === 24 || value === 32;
}

function readParameterAdmission(key: Key) {
    const descriptor = getPluginById('crust');
    const parameter = descriptor?.parameters.find((parameter) => parameter.id === key);
    const undeclaredDefaults = descriptor?.undeclaredParameterDefaults;
    let defaultValue: number | undefined;
    if (parameter) {
        defaultValue = parameter.defaultValue;
    } else if (undeclaredDefaults && Object.hasOwn(undeclaredDefaults, key)) {
        defaultValue = undeclaredDefaults[key];
    }
    if (
        typeof defaultValue !== 'number' ||
        !Number.isFinite(defaultValue) ||
        (key === 'outputBitDepth' && !isOutputBitDepth(defaultValue))
    ) {
        return null;
    }
    return { defaultValue, recordingEligible: parameter?.automatable === true };
}

function start(scope: Scope, key: Key): number {
    if (scope.disposed || typeof DEFAULT_CRUST_PATCH[key] !== 'number') {
        return -1;
    }
    const previous = scope.gestures.get(key);
    if (previous?.pending) {
        notifyUser('Previous Crust parameter edit is still applying', 'warning');
        return -1;
    }
    if (previous) {
        cancel(scope, previous);
    }
    const target = resolveEligibleDeviceWriteTarget(scope.deviceId);
    if (target.status !== 'eligible') {
        return -1;
    }
    const owner = trackStore.value?.tracks.find((track) => track.id === target.trackId);
    const device = owner?.devices.find((candidate) => candidate.id === scope.deviceId);
    const admission = readParameterAdmission(key);
    if (!owner || device?.type !== 'crust' || !admission) {
        return -1;
    }
    paramBatcher.cancel(`${scope.deviceId}:${key}`);
    const gesture: Gesture = {
        token: ++scope.sequence,
        deviceId: scope.deviceId,
        trackId: owner.id,
        key,
        deviceIds: owner.devices.map((device) => device.id),
        frozen: owner.frozen,
        present: Object.hasOwn(device.parameterValues, key),
        value: device.parameterValues[key],
        defaultValue: admission.defaultValue,
        recordingEligible: admission.recordingEligible,
        root: captureProjectRootIdentity(),
        project: captureProjectTransitionAuthority(),
        runtime: captureDeviceParameterRuntimeWriteAuthority(owner.id, device.id, key),
        recording: captureTouchAutomationRecordingAuthority(owner.id, createDeviceAutomationTargetId(device.id, key)),
        cancelled: false,
        committed: false,
        settled: false,
    };
    scope.gestures.set(key, gesture);
    return gesture.token;
}

function current(scope: Scope, gesture: Gesture): boolean {
    return !gesture.cancelled && scope.gestures.get(gesture.key) === gesture && !!readTarget(gesture);
}

function deleteInstalledGesture(scope: Scope, gesture: Gesture): void {
    if (scope.gestures.get(gesture.key) === gesture) {
        scope.gestures.delete(gesture.key);
    }
}

function notifySettlementFailure(errors: unknown[], fallback = 'Crust parameter change failed'): void {
    let message = '';
    for (const error of errors) {
        const detail = failureDetail(error, fallback);
        if (message.includes(detail)) {
            continue;
        }
        message = message ? `${message}; ${detail}` : detail;
    }
    if (message) {
        notifyUser(message, 'error');
    }
}

function finishCommit(scope: Scope, gesture: Gesture, admitted: boolean): SettlementFailure | undefined {
    try {
        if (gesture.settled) {
            return undefined;
        }
        return retire(scope, gesture, !gesture.committed, admitted);
    } finally {
        deleteInstalledGesture(scope, gesture);
    }
}

async function commit(scope: Scope, gesture: Gesture): Promise<void> {
    let failure: SettlementFailure | undefined;
    let admitted = false;
    try {
        const value = gesture.preview;
        if (value === undefined || value === (gesture.value ?? gesture.defaultValue)) {
            admitted = true;
            return;
        }
        await executeUserAppAction(
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: gesture.deviceId,
                    paramId: gesture.key,
                    value,
                    expectedTrackId: gesture.trackId,
                    expectedDeviceType: 'crust',
                    expectedDeviceIds: gesture.deviceIds,
                    expectedTrackFrozen: gesture.frozen,
                    expectedValuePresent: gesture.present,
                    expectedValue: gesture.value,
                    automationRecordingPolicy: 'suppressed',
                },
            },
            {
                shouldExecute: () => {
                    const admissible = current(scope, gesture);
                    if (!admissible) {
                        failure = { errors: [new Error('Crust parameter change was refused')] };
                    }
                    return admissible;
                },
                deviceParameterRuntimeAuthority: {
                    trackId: gesture.trackId,
                    deviceId: gesture.deviceId,
                    paramId: gesture.key,
                    owner: gesture.runtime.owner,
                    isCurrent: gesture.runtime.canCommit,
                },
                onCommitted: () => {
                    admitted = true;
                    gesture.committed = true;
                },
            }
        );
    } catch (error) {
        failure = { errors: [error] };
    } finally {
        const cleanupFailure = finishCommit(scope, gesture, admitted);
        const errors: unknown[] = [];
        if (failure) {
            errors.push(...failure.errors);
        }
        if (cleanupFailure) {
            errors.push(...cleanupFailure.errors);
        }
        if (errors.length > 0) {
            notifySettlementFailure(errors);
        }
    }
}

function applyChange(
    scope: Scope,
    gesture: Gesture,
    value: number,
    transient: boolean,
    recordingSample: boolean
): Promise<void> {
    try {
        const bounded = clampDeviceParameterValue({ deviceType: 'crust', paramId: gesture.key, value });
        const accepted = setDeviceParameter(scope.deviceId, gesture.key, bounded, {
            transient: true,
            runtimeOwner: gesture.runtime.owner,
            automationRecordingOwner: gesture.recording.owner,
            automationRecordingPolicy: recordingSample && gesture.recordingEligible ? undefined : 'suppressed',
        });
        if (!accepted) {
            cancel(scope, gesture, true);
            return Promise.resolve();
        }
        gesture.preview = bounded;
        setCrustParam(scope.deviceId, gesture.key, bounded);
        if (transient) {
            return Promise.resolve();
        }
        gesture.pending = commit(scope, gesture);
        return gesture.pending;
    } catch (error) {
        const cleanupFailure = collectCancellation(scope, gesture, true);
        const errors = [error];
        if (cleanupFailure) {
            errors.push(...cleanupFailure.errors);
        }
        notifySettlementFailure(errors, 'Crust parameter preview failed');
        return Promise.resolve();
    }
}

function change(scope: Scope, key: Key, value: number, transient = false, recordingSample = true): Promise<void> {
    if (!Number.isFinite(value) || scope.disposed || (key === 'outputBitDepth' && !isOutputBitDepth(value))) {
        return Promise.resolve();
    }
    const previous = scope.gestures.get(key);
    if (!previous || (previous.cancelled && previous.reacquirable && !previous.pending)) {
        start(scope, key);
    }
    const gesture = scope.gestures.get(key);
    if (!gesture) {
        return Promise.resolve();
    }
    if (gesture.pending) {
        return gesture.pending;
    }
    if (gesture.cancelled) {
        return Promise.resolve();
    }
    if (!current(scope, gesture) || (!recordingSample && !gesture.runtime.canCommit())) {
        cancel(scope, gesture);
        return Promise.resolve();
    }
    return applyChange(scope, gesture, value, transient, recordingSample);
}

/** One mounted panel owns numeric previews; project truth changes only at a physical terminal. */
export function createCrustParameterGesture(deviceId: string) {
    const scope: Scope = { deviceId, sequence: 0, disposed: false, gestures: new Map() };
    mountedScopes.add(scope);
    const unsubscribe = trackStore.subscribe(() => {
        // A staged preset may still abort. Its committed effect owns preview retirement and ordered replay.
        for (const stage of stagedPresets.values()) {
            if (stage.deviceId === deviceId && stage.ownsProjection()) {
                return;
            }
        }
        for (const gesture of scope.gestures.values()) {
            if (!gesture.pending && !readTarget(gesture)) {
                cancel(scope, gesture);
            }
        }
        hydrate(scope);
    });
    hydrate(scope);
    return {
        start: (key: Key) => start(scope, key),
        isCurrent: (key: Key, token: string | number) => {
            const gesture = scope.gestures.get(key);
            return gesture?.token === token && current(scope, gesture) && !gesture.pending;
        },
        change: (key: Key, value: number, transient = false, recordingSample = true) =>
            change(scope, key, value, transient, recordingSample),
        settle: (key: Key) => {
            const gesture = scope.gestures.get(key);
            if (!gesture || !current(scope, gesture) || !gesture.runtime.canCommit()) {
                if (gesture) {
                    cancel(scope, gesture);
                }
                return Promise.resolve();
            }
            gesture.pending ??= commit(scope, gesture);
            return gesture.pending;
        },
        cancel: (key: Key) => {
            const gesture = scope.gestures.get(key);
            if (gesture) {
                cancel(scope, gesture, true);
            }
        },
        dispose: () => {
            scope.disposed = true;
            mountedScopes.delete(scope);
            unsubscribe();
            for (const gesture of scope.gestures.values()) {
                if (!gesture.pending) {
                    cancel(scope, gesture);
                }
            }
        },
    };
}
