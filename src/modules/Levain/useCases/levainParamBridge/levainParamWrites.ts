import { createRafBatcher, type RafBatcher } from '#/utils/DOM/createRafBatcher';

import {
    getArticulationId,
    isArticulationType,
    type LevainPatch,
    type MicPositionType,
} from '../../models/LevainPatch';
import { levainStore, setCurrentArticulation, setLevainParam, setMacro } from '../../stores/levainStore';
import { getLevainProjectParameterId } from '../getLevainProjectParameterId';
import { projectLevainPatchToEngineParameters } from '../projectLevainPatchToEngineParameters';

import { camelToSnake } from './camelToSnake';

import type { LevainBridgeDeps, LevainDevice, LevainWriteTarget } from './levainBridgeRegistration';

type LevainParamWriteState = {
    deps: LevainBridgeDeps;
    activeDevice: (deviceId: string) => LevainDevice | undefined;
    paramBatcher: RafBatcher<number>;
    pendingKeysByDevice: Map<string, Set<string>>;
};

/**
 * One engine-spelled write to both carriers of the strip.
 *
 * The worklet write is unchanged; the native send is additive, and silent
 * when the live session is not carrying this device. Both are needed at
 * once because a natively carried strip still keeps its Web Audio node as
 * the fallback carrier — the node has to hold the current value for the
 * moment the session's gate reopens at Stop.
 *
 * Every engine-spelled write in this bridge goes through here, so there is
 * one place that knows a Levain device has two carriers.
 */
function setRuntimeParam(
    state: LevainParamWriteState,
    target: LevainWriteTarget,
    rustKey: string,
    value: number
): void {
    state.activeDevice(target.deviceId)?.setParam(rustKey, value);
    state.deps.writeNativeBuiltinParameters(target.trackId, target.deviceId, { [rustKey]: value });
}

/**
 * One controller gesture to both carriers of the strip.
 *
 * The twin of [`setRuntimeParam`] for the messages that are not parameters:
 * a continuous controller reaches the instrument through its own controller
 * surface on either carrier, so a macro bound to one is sent twice for the
 * same reason a parameter is — the natively carried strip sounds it, and
 * the Web Audio node holds it for the moment the session's gate reopens.
 *
 * `value` is the raw 7-bit byte, which is the only scale either surface
 * reads: the instrument divides expression and dynamics by full scale
 * itself, so a normalized fraction sent here would land as near silence.
 * Channel 0, because a macro is moved by the panel rather than played on a
 * channel, and the body applies a controller to the whole instrument.
 */
function sendCc(state: LevainParamWriteState, target: LevainWriteTarget, controller: number, value: number): void {
    state.activeDevice(target.deviceId)?.handleCc(controller, value);
    void state.deps.sendNativeLiveMidiControl({
        trackId: target.trackId,
        deviceId: target.deviceId,
        controller,
        value,
        channel: 0,
    });
}

function flushParam(state: LevainParamWriteState, compositeKey: string, value: number): void {
    const parts = compositeKey.split(':');
    const deviceId = parts[0];
    if (!deviceId) {
        return;
    }
    state.pendingKeysByDevice.get(deviceId)?.delete(compositeKey);
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    const rustKey = parts.slice(1).join(':');
    setRuntimeParam(state, target, rustKey, value);
    state.deps.persistDeviceParam(deviceId, getLevainProjectParameterId(rustKey), value);
}

function queueParam(state: LevainParamWriteState, deviceId: string, rustKey: string, value: number): void {
    const compositeKey = `${deviceId}:${rustKey}`;
    let keys = state.pendingKeysByDevice.get(deviceId);
    if (!keys) {
        keys = new Set<string>();
        state.pendingKeysByDevice.set(deviceId, keys);
    }
    keys.add(compositeKey);
    state.paramBatcher.schedule(compositeKey, value, (key, latest) => flushParam(state, key, latest));
}

function isMasterGainQueued(state: LevainParamWriteState, deviceId: string): boolean {
    return state.pendingKeysByDevice.get(deviceId)?.has(`${deviceId}:master_gain`) ?? false;
}

function cancelPendingParameters(state: LevainParamWriteState, deviceId: string): void {
    const pendingKeys = state.pendingKeysByDevice.get(deviceId);
    if (pendingKeys) {
        for (const key of pendingKeys) {
            state.paramBatcher.cancel(key);
        }
        state.pendingKeysByDevice.delete(deviceId);
    }
}

function setLevainParamWithAudio<TKey extends keyof LevainPatch>(
    state: LevainParamWriteState,
    deviceId: string,
    key: TKey,
    value: LevainPatch[TKey]
): void {
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    if (key === 'currentArticulation' && isArticulationType(value)) {
        // `setCurrentArticulation`, not the generic setter: it also resolves
        // `currentArticulationDisplay` from the patch entry, which is what the
        // panel's "Artic" readout renders.
        setCurrentArticulation(deviceId, value);
        setRuntimeParam(state, target, 'current_articulation', getArticulationId(value));
        return;
    }

    setLevainParam(deviceId, key, value);

    if (typeof value === 'number') {
        const rustKey = camelToSnake(String(key));
        queueParam(state, deviceId, rustKey, value);
    } else {
        const maybeObject: unknown = value;
        if (typeof maybeObject !== 'object' || maybeObject === null) {
            return;
        }

        for (const [childKey, childVal] of Object.entries(maybeObject)) {
            if (typeof childVal === 'number') {
                const rustKey = `${camelToSnake(String(key))}_${camelToSnake(childKey)}`;
                queueParam(state, deviceId, rustKey, childVal);
            } else if (typeof childVal === 'boolean') {
                const rustKey = `${camelToSnake(String(key))}_${camelToSnake(childKey)}`;
                queueParam(state, deviceId, rustKey, childVal ? 1.0 : 0.0);
            }
        }
    }
}

// Macros are fire-and-forget performance gestures. A macro *position*
// (`patch.macros[index]`, written by `setMacro` below and rendered by the
// panel's macro strip) lives in the session only and is never saved: a reopened
// project shows every knob at its default. The per-engine effects a macro fans
// out to (CC gestures via `handleCc`; the
// 'humanize'/'mic_*_volume'/'tone'/'attack'/'release' slots via
// `setRuntimeParam`) are deliberately NOT mirrored back into the individual
// `patch.micPositions` / `patch.humanize` store fields, and are not routed
// through `persistDeviceParam`: a macro is a many-to-one control whose
// inverse onto discrete patch fields is not well-defined (e.g. Space drives
// two mic volumes; Tightness is `1 - value`). Reopening the panel therefore
// shows the pre-macro per-field values while the macro knob retains its set
// position. Use the granular controls (`setLevainParamWithAudio`) when a
// change must be reflected and persisted per field.
const MACRO_CONTROLLERS: Readonly<Record<string, number>> = {
    Dynamics: 1,
    Expression: 11,
    Vibrato: 2,
};

const MACRO_PARAMETERS: Readonly<Record<string, string>> = {
    Tone: 'tone',
    Attack: 'attack',
    Release: 'release',
};

function sendSpaceMacro(
    state: LevainParamWriteState,
    target: LevainWriteTarget,
    loadedMicPositions: readonly (MicPositionType | null)[] | null,
    value: number
): void {
    // The room mic is whichever loaded index carries the 'room' position type —
    // not a fixed index, since a bank's mic order is author-defined and most
    // shipped banks carry no room mic at all. The compact MicBlendSlider
    // resolves the same way, so both controls always agree on which index is
    // 'room'.
    const roomIndex = loadedMicPositions ? loadedMicPositions.indexOf('room') : -1;
    if (roomIndex === -1) {
        // No loaded room mic: nothing for Space to blend toward.
        return;
    }
    const closeIndex = loadedMicPositions ? loadedMicPositions.indexOf('close') : -1;
    if (closeIndex !== -1) {
        setRuntimeParam(state, target, `mic_${closeIndex}_volume`, 1.0 - value * 0.5);
    }
    setRuntimeParam(state, target, `mic_${roomIndex}_volume`, value);
}

/** Send a macro that has its own engine control. Tightness and Space have none: they write patch values. */
function sendEngineHeldMacro(
    state: LevainParamWriteState,
    target: LevainWriteTarget,
    label: string,
    value: number
): void {
    // The three gestures every carrier reads as a controller rather than as
    // a parameter: dynamics, expression and vibrato are the instrument's own
    // continuous controllers, so they travel the controller door on both
    // carriers while the other slots travel the parameter one.
    const controller = Object.hasOwn(MACRO_CONTROLLERS, label) ? MACRO_CONTROLLERS[label] : undefined;
    if (controller !== undefined) {
        sendCc(state, target, controller, Math.round(value * 127));
        return;
    }
    const parameter = Object.hasOwn(MACRO_PARAMETERS, label) ? MACRO_PARAMETERS[label] : undefined;
    if (parameter !== undefined) {
        setRuntimeParam(state, target, parameter, value);
    }
}

function setMacroWithAudio(state: LevainParamWriteState, deviceId: string, index: number, value: number): void {
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    setMacro(deviceId, index, value);

    const storeState = levainStore.value?.[deviceId];
    if (!storeState) {
        return;
    }

    const label = storeState.patch.macroLabels[index];
    if (label === undefined) {
        return;
    }
    if (label === 'Tightness') {
        setRuntimeParam(state, target, 'humanize', 1.0 - value);
        return;
    }
    if (label === 'Space') {
        sendSpaceMacro(state, target, storeState.loadedMicPositions, value);
        return;
    }
    sendEngineHeldMacro(state, target, label, value);
}

/** Reflect an accepted patch without writing it back or discarding unrelated queued edits. */
function applyPatchToEngine(
    state: LevainParamWriteState,
    deviceId: string,
    patch: LevainPatch,
    savedParameters: Readonly<Record<string, number>>
): void {
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    for (const { name, value } of projectLevainPatchToEngineParameters(patch)) {
        const key = `${deviceId}:${name}`;
        state.paramBatcher.cancel(key);
        state.pendingKeysByDevice.get(deviceId)?.delete(key);
        setRuntimeParam(state, target, name, value);
    }

    // The engine keeps these across instruments, so the positions the panel shows have to be sent.
    // A saved vibrato depth drives the same engine control as the Vibrato knob and outranks it.
    const savedVibratoDepth = savedParameters.vibratoDepth;
    for (const [index, value] of patch.macros.entries()) {
        const label = patch.macroLabels[index];
        if (label === 'Vibrato' && savedVibratoDepth !== undefined) {
            setRuntimeParam(state, target, 'vibrato_depth', savedVibratoDepth);
        } else if (label !== undefined) {
            sendEngineHeldMacro(state, target, label, value);
        }
    }
}

type MicParamWrite = {
    deviceId: string;
    micIndex: number;
    param: string;
    value: number;
};

function sendMicParamToEngine(state: LevainParamWriteState, write: MicParamWrite): void {
    const { deviceId, micIndex, param, value } = write;
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    queueParam(state, deviceId, `mic_${micIndex}_${param}`, value);
}

/**
 * Owns the parameter/controller write carriers and their coalescing batcher.
 */
export function createLevainParamWrites(
    deps: LevainBridgeDeps,
    activeDevice: (deviceId: string) => LevainDevice | undefined
) {
    // §33.2 — Shared rAF-batch primitive. Last-write-wins per rustKey,
    // coalesced into one flush per animation frame.
    // Modified to include deviceId in the flush param.
    // We can use a composite key for the batcher: `${deviceId}:${rustKey}`
    const state: LevainParamWriteState = {
        deps,
        activeDevice,
        paramBatcher: createRafBatcher<number>(),
        // Track which composite keys are currently pending per device so teardown
        // can cancel exactly this device's batches. The batcher does not expose its
        // key set, so we mirror it here; entries are dropped on flush and on cancel.
        pendingKeysByDevice: new Map(),
    };

    return {
        setRuntimeParam: (target: LevainWriteTarget, rustKey: string, value: number) =>
            setRuntimeParam(state, target, rustKey, value),
        cancelPendingParameters: (deviceId: string) => cancelPendingParameters(state, deviceId),
        isMasterGainQueued: (deviceId: string) => isMasterGainQueued(state, deviceId),
        setLevainParamWithAudio: <TKey extends keyof LevainPatch>(
            deviceId: string,
            key: TKey,
            value: LevainPatch[TKey]
        ) => setLevainParamWithAudio(state, deviceId, key, value),
        setMacroWithAudio: (deviceId: string, index: number, value: number) =>
            setMacroWithAudio(state, deviceId, index, value),
        applyPatchToEngine: (deviceId: string, patch: LevainPatch, savedParameters: Readonly<Record<string, number>>) =>
            applyPatchToEngine(state, deviceId, patch, savedParameters),
        sendMicParamToEngine: (deviceId: string, micIndex: number, param: string, value: number) =>
            sendMicParamToEngine(state, { deviceId, micIndex, param, value }),
        readRegistrySizes: () =>
            Object.freeze({
                pendingKeysByDevice: state.pendingKeysByDevice.size,
                pendingParamBatches: state.paramBatcher.pendingSize,
            }),
    };
}
