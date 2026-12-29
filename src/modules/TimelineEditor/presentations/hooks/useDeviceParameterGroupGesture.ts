import {
    type Dispatch,
    type RefObject,
    type SetStateAction,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react';

import { useStore } from '#/infra/store/useStore';
import { readDeviceParameterPreview, subscribeDeviceParameterPreview, trackStore } from '#/modules/Arrangement/stores';
import {
    beginDeviceParameterPreview,
    derivedDeviceParameterValue,
    setDeviceParameter,
} from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { executeUserAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { createDeviceAutomationTargetId } from '#/utils/automationDeviceTarget';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type DeviceParameterView as DeviceParameter } from '../../models/PluginDescriptorViewTypes';
import { type Device, type Track } from '../../models/TrackViewTypes';

type GroupGestureParameter = {
    paramId: string;
    previewKey: string;
    valuePresent: boolean;
    value: number | undefined;
    defaultValue: number;
    previewValue: number | undefined;
    preview?: ReturnType<typeof beginDeviceParameterPreview>;
    runtimeAuthority: ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority>;
    recordingAuthority: ReturnType<typeof captureTouchAutomationRecordingAuthority>;
};

type ParameterGroupGesture = {
    id: number;
    rootIdentity: string;
    trackId: string;
    deviceId: string;
    deviceType: string;
    deviceIds: string[];
    frozen: boolean | undefined;
    authority: ReturnType<typeof captureProjectTransitionAuthority>;
    parameters: GroupGestureParameter[];
    invalidated: boolean;
    settling: boolean;
    committed: boolean;
};

function previewKeyFor(trackId: string, deviceId: string, paramId: string): string {
    return JSON.stringify([captureProjectRootIdentity(), trackId, deviceId, paramId]);
}

function uniqueDeviceOwner(tracks: readonly Track[], deviceId: string): Track | undefined {
    const owners = tracks.filter((track) => track.devices.some((candidate) => candidate.id === deviceId));
    return owners.length === 1 ? owners[0] : undefined;
}

function ownsGestureDeviceLayout(tracks: readonly Track[], owner: Track, gesture: ParameterGroupGesture): boolean {
    if (owner.id !== gesture.trackId) {
        return false;
    }
    if (tracks.filter((track) => track.id === owner.id).length !== 1) {
        return false;
    }
    if (owner.devices.length !== gesture.deviceIds.length) {
        return false;
    }
    return owner.devices.every((candidate, index) => candidate.id === gesture.deviceIds[index]);
}

function uniqueGestureDevice(owner: Track, deviceId: string): Device | undefined {
    const matches = owner.devices.filter((candidate) => candidate.id === deviceId);
    return matches.length === 1 ? matches[0] : undefined;
}

function hasUnchangedStartingValues(device: Device, gesture: ParameterGroupGesture): boolean {
    return gesture.parameters.every((entry) => {
        const valuePresent = Object.hasOwn(device.parameterValues, entry.paramId);
        if (valuePresent !== entry.valuePresent) {
            return false;
        }
        return !entry.valuePresent || device.parameterValues[entry.paramId] === entry.value;
    });
}

/** The device as the gesture started with it, while the gesture is still its owner. */
function readGestureDevice(gesture: ParameterGroupGesture, requireStartingValue: boolean) {
    if (!gesture.authority.isCurrent() || captureProjectRootIdentity() !== gesture.rootIdentity) {
        return undefined;
    }
    const tracks = trackStore.value?.tracks ?? [];
    const owner = uniqueDeviceOwner(tracks, gesture.deviceId);
    if (!owner || !ownsGestureDeviceLayout(tracks, owner, gesture)) {
        return undefined;
    }
    const device = uniqueGestureDevice(owner, gesture.deviceId);
    if (!device || device.type !== gesture.deviceType) {
        return undefined;
    }
    if (requireStartingValue) {
        if (owner.frozen !== gesture.frozen) {
            return undefined;
        }
        if (!hasUnchangedStartingValues(device, gesture)) {
            return undefined;
        }
    }
    return device;
}

/** What plays for a device's parameter: its saved value, else what a saved parameter sets, else its default. */
function playingValue(device: Pick<Device, 'type' | 'parameterValues'>, paramId: string, defaultValue: number): number {
    return (
        device.parameterValues[paramId] ??
        derivedDeviceParameterValue(device.type, paramId, device.parameterValues) ??
        defaultValue
    );
}

function restoreGesturePreview(gesture: ParameterGroupGesture): void {
    const device = readGestureDevice(gesture, false);
    if (!device) {
        return;
    }
    for (const entry of gesture.parameters) {
        if (entry.previewValue === undefined || !entry.runtimeAuthority.canCommit()) {
            continue;
        }
        const value = playingValue(device, entry.paramId, entry.defaultValue);
        if (entry.previewValue !== value) {
            setDeviceParameter(gesture.deviceId, entry.paramId, value, {
                transient: true,
                automationRecordingPolicy: 'suppressed',
                runtimeOwner: entry.runtimeAuthority.owner,
            });
        }
    }
}

function releaseGestureTouchAutomation(gesture: ParameterGroupGesture): void {
    for (const entry of gesture.parameters) {
        entry.recordingAuthority.release();
    }
}

type GroupGestureContext = {
    device: Device;
    trackId: string;
    params: readonly DeviceParameter[];
    groupLabel: string;
    gestureRef: RefObject<ParameterGroupGesture | null>;
    gestureSequenceRef: RefObject<number>;
    mountedRef: RefObject<boolean>;
    cancelOnUnmountRef: RefObject<() => void>;
    setGestureOwner: Dispatch<SetStateAction<number | undefined>>;
};

function cancelGesture(context: GroupGestureContext, gesture: ParameterGroupGesture): void {
    if (gesture.invalidated || gesture.settling) {
        return;
    }
    gesture.invalidated = true;
    releaseGestureTouchAutomation(gesture);
    try {
        restoreGesturePreview(gesture);
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Device parameter preview restoration failed', 'error');
    }
    for (const entry of gesture.parameters) {
        entry.preview?.release();
        entry.runtimeAuthority.release();
    }
    if (context.mountedRef.current && context.gestureRef.current === gesture) {
        context.setGestureOwner(undefined);
    }
}

function startGesture(context: GroupGestureContext): number {
    const { device, trackId, params } = context;
    const previous = context.gestureRef.current;
    if (previous?.settling) {
        notifyUser('Previous device parameter edit is still applying', 'warning');
        return -1;
    }
    if (previous) {
        cancelGesture(context, previous);
    }
    const liveOwner = trackStore.value?.tracks.find((track) => track.id === trackId);
    const gesture: ParameterGroupGesture = {
        id: ++context.gestureSequenceRef.current,
        rootIdentity: captureProjectRootIdentity(),
        trackId,
        deviceId: device.id,
        deviceType: device.type,
        deviceIds: liveOwner?.devices.map((candidate) => candidate.id) ?? [],
        frozen: liveOwner?.frozen,
        authority: captureProjectTransitionAuthority(),
        parameters: params.map((param) => ({
            paramId: param.id,
            previewKey: previewKeyFor(trackId, device.id, param.id),
            valuePresent: Object.hasOwn(device.parameterValues, param.id),
            value: device.parameterValues[param.id],
            defaultValue: param.defaultValue,
            previewValue: undefined,
            runtimeAuthority: captureDeviceParameterRuntimeWriteAuthority(trackId, device.id, param.id),
            recordingAuthority: captureTouchAutomationRecordingAuthority(
                trackId,
                createDeviceAutomationTargetId(device.id, param.id)
            ),
        })),
        invalidated: false,
        settling: false,
        committed: false,
    };
    context.gestureRef.current = gesture;
    context.setGestureOwner(gesture.id);
    if (!readGestureDevice(gesture, true)) {
        gesture.invalidated = true;
        notifyUser('Device parameter target changed; edit was not applied', 'warning');
    }
    return gesture.id;
}

function finishGesture(context: GroupGestureContext, gesture: ParameterGroupGesture): void {
    if (!gesture.committed) {
        try {
            restoreGesturePreview(gesture);
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'Device parameter preview restoration failed', 'error');
        }
    }
    for (const entry of gesture.parameters) {
        entry.preview?.release();
        entry.runtimeAuthority.release();
    }
    if (context.gestureRef.current === gesture) {
        context.gestureRef.current = null;
        if (context.mountedRef.current) {
            context.setGestureOwner(undefined);
        }
    }
}

function canAcceptGestureInput(gesture: ParameterGroupGesture, isPhysicalInput: boolean): boolean {
    if (gesture.invalidated || gesture.settling) {
        return false;
    }
    const previewsOwned = gesture.parameters.every(
        (entry) => entry.previewValue === undefined || entry.preview?.owns() === true
    );
    const authoritiesCurrent =
        isPhysicalInput || gesture.parameters.every((entry) => entry.runtimeAuthority.canCommit());
    return previewsOwned && authoritiesCurrent && !!readGestureDevice(gesture, true);
}

function updateGesturePreview(gesture: ParameterGroupGesture, entry: GroupGestureParameter, nextValue: number): void {
    if (readDeviceParameterPreview(entry.previewKey)?.owner !== entry.runtimeAuthority.owner) {
        entry.preview = beginDeviceParameterPreview(
            entry.previewKey,
            entry.runtimeAuthority.owner,
            () => !gesture.invalidated && entry.runtimeAuthority.canCommit() && !!readGestureDevice(gesture, true)
        );
    }
    entry.preview?.update(nextValue);
}

function change(context: GroupGestureContext, paramId: string, nextValue: number, isTransient = true): void {
    if (!context.mountedRef.current) {
        return;
    }
    const gesture = context.gestureRef.current;
    if (!gesture || gesture.settling) {
        return;
    }
    if (!canAcceptGestureInput(gesture, isTransient)) {
        cancelGesture(context, gesture);
        notifyUser('Device parameter target changed; edit was not applied', 'warning');
        return;
    }
    if (!Number.isFinite(nextValue)) {
        cancelGesture(context, gesture);
        return;
    }
    const entry = gesture.parameters.find((candidate) => candidate.paramId === paramId);
    if (!entry) {
        return;
    }
    const previewOptions: NonNullable<Parameters<typeof setDeviceParameter>[3]> = {
        transient: true,
        runtimeOwner: entry.runtimeAuthority.owner,
        automationRecordingOwner: entry.recordingAuthority.owner,
    };
    entry.previewValue = nextValue;
    try {
        if (!setDeviceParameter(gesture.deviceId, paramId, nextValue, previewOptions)) {
            cancelGesture(context, gesture);
            return;
        }
        updateGesturePreview(gesture, entry, nextValue);
    } catch (error) {
        cancelGesture(context, gesture);
        notifyUser(error instanceof Error ? error.message : 'Device parameter preview failed', 'error');
        return;
    }
    if (!isTransient) {
        settleGesture(context);
    }
}

function settleGesture(context: GroupGestureContext): void {
    const gesture = context.gestureRef.current;
    if (!gesture || gesture.invalidated || gesture.settling) {
        return;
    }
    const device = readGestureDevice(gesture, true);
    if (!device) {
        cancelGesture(context, gesture);
        return;
    }
    const changes: Array<{ entry: GroupGestureParameter; value: number }> = [];
    for (const entry of gesture.parameters) {
        if (entry.previewValue === undefined) {
            continue;
        }
        if (entry.previewValue === playingValue(device, entry.paramId, entry.defaultValue)) {
            continue;
        }
        changes.push({ entry, value: entry.previewValue });
    }
    if (!changes.every(({ entry }) => entry.runtimeAuthority.canCommit())) {
        cancelGesture(context, gesture);
        return;
    }
    if (changes.length === 0) {
        releaseGestureTouchAutomation(gesture);
        finishGesture(context, gesture);
        return;
    }
    gesture.settling = true;
    releaseGestureTouchAutomation(gesture);
    const actions: AppAction[] = changes.map(({ entry, value }) => ({
        type: 'setDeviceParameter',
        payload: {
            deviceId: gesture.deviceId,
            paramId: entry.paramId,
            value,
            automationRecordingPolicy: 'suppressed',
            expectedTrackId: gesture.trackId,
            expectedDeviceType: gesture.deviceType,
            expectedDeviceIds: gesture.deviceIds,
            expectedValuePresent: entry.valuePresent,
            expectedValue: entry.value,
            expectedTrackFrozen: gesture.frozen,
        },
    }));
    void executeUserAppActionBatch(actions, {
        groupLabel: context.groupLabel,
        shouldExecute: () =>
            gesture.authority.isCurrent() &&
            captureProjectRootIdentity() === gesture.rootIdentity &&
            changes.every(({ entry }) => entry.preview?.owns() === true),
        deviceParameterRuntimeAuthority: (action) => {
            if (action.type !== 'setDeviceParameter' || action.payload.deviceId !== gesture.deviceId) {
                return undefined;
            }
            const entry = gesture.parameters.find((candidate) => candidate.paramId === action.payload.paramId);
            if (!entry) {
                return undefined;
            }
            return {
                trackId: gesture.trackId,
                deviceId: gesture.deviceId,
                paramId: entry.paramId,
                owner: entry.runtimeAuthority.owner,
                isCurrent: entry.runtimeAuthority.canCommit,
            };
        },
        onCommitted: () => {
            gesture.committed = true;
        },
    }).then(
        () => finishGesture(context, gesture),
        (error: unknown) => {
            finishGesture(context, gesture);
            notifyUser(error instanceof Error ? error.message : 'Device parameter change failed', 'error');
        }
    );
}

function isGestureCurrent(context: GroupGestureContext, token: number): boolean {
    const gesture = context.gestureRef.current;
    return gesture?.id === token && canAcceptGestureInput(gesture, true);
}

function cancel(context: GroupGestureContext): void {
    const gesture = context.gestureRef.current;
    if (gesture) {
        cancelGesture(context, gesture);
    }
}

function syncGestureTarget(context: GroupGestureContext): void {
    const { trackId, device, params } = context;
    const gesture = context.gestureRef.current;
    if (
        gesture &&
        !gesture.invalidated &&
        !gesture.settling &&
        (gesture.trackId !== trackId ||
            gesture.deviceId !== device.id ||
            gesture.parameters.length !== params.length ||
            gesture.parameters.some((entry, index) => entry.paramId !== params[index]?.id) ||
            !readGestureDevice(gesture, true))
    ) {
        cancelGesture(context, gesture);
        if (gesture.parameters.some((entry) => entry.previewValue !== undefined)) {
            notifyUser('Device parameter target changed; edit was not applied', 'warning');
        }
    }
    context.cancelOnUnmountRef.current = () => {
        const current = context.gestureRef.current;
        if (current) {
            cancelGesture(context, current);
        }
    };
}

/**
 * Drives one gesture over several parameters of one device and commits the values
 * it changed as one grouped history entry.
 */
export function useDeviceParameterGroupGesture({
    device,
    trackId,
    params,
    groupLabel,
}: {
    device: Device;
    trackId: string;
    params: readonly DeviceParameter[];
    groupLabel: string;
}) {
    useStore(trackStore, { tracks: [], selectedTrackId: null });
    const gestureRef = useRef<ParameterGroupGesture | null>(null);
    const gestureSequenceRef = useRef(0);
    const [gestureOwner, setGestureOwner] = useState<number | undefined>(undefined);
    const mountedRef = useRef(true);
    const cancelOnUnmountRef = useRef<() => void>(() => undefined);
    const previewSnapshot = useSyncExternalStore(
        (listener) => {
            const unsubscribes = params.map((param) =>
                subscribeDeviceParameterPreview(previewKeyFor(trackId, device.id, param.id), listener)
            );
            return () => {
                for (const unsubscribe of unsubscribes) {
                    unsubscribe();
                }
            };
        },
        () =>
            params
                .map((param) => {
                    const preview = readDeviceParameterPreview(previewKeyFor(trackId, device.id, param.id));
                    if (!preview?.isCurrent() || preview.value === undefined || !Number.isFinite(preview.value)) {
                        return '';
                    }
                    return String(preview.value);
                })
                .join(',')
    );
    const previewValues = previewSnapshot.split(',');
    const previews: Record<string, number> = {};
    for (const [index, param] of params.entries()) {
        const previewValue = previewValues[index];
        if (previewValue !== undefined && previewValue !== '') {
            previews[param.id] = Number(previewValue);
        }
    }
    const context: GroupGestureContext = {
        device,
        trackId,
        params,
        groupLabel,
        gestureRef,
        gestureSequenceRef,
        mountedRef,
        cancelOnUnmountRef,
        setGestureOwner,
    };
    useLayoutEffect(() => syncGestureTarget(context));
    useLayoutEffect(() => {
        mountedRef.current = true;
        const cancelOnUnmount = cancelOnUnmountRef.current;
        return () => {
            mountedRef.current = false;
            cancelOnUnmount();
        };
    }, []);
    return {
        previews,
        gestureOwner,
        startGesture: () => startGesture(context),
        isGestureCurrent: (token: number) => isGestureCurrent(context, token),
        change: (paramId: string, value: number, isTransient = true) => change(context, paramId, value, isTransient),
        settleGesture: () => settleGesture(context),
        cancel: () => cancel(context),
    };
}
