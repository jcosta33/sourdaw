import { createRafBatcher, type RafBatcher } from '#/utils/DOM/createRafBatcher';

import {
    getLevainMacroIndex,
    getLevainMacroParamId,
    LEVAIN_MACRO_DEFAULTS,
    readSavedLevainMacro,
} from '../../models/LevainMacros';
import {
    getArticulationId,
    isArticulationType,
    type LevainPatch,
    type MicPositionType,
} from '../../models/LevainPatch';
import { levainStore, setCurrentArticulation, setLevainParam, setMacro } from '../../stores/levainStore';
import { clearSavedLevainMacro } from '../clearSavedLevainMacro';
import { findProjectLevainDevice } from '../findProjectLevainDevice';
import { getLevainProjectParameterId } from '../getLevainProjectParameterId';
import { projectLevainPatchToEngineParameters } from '../projectLevainPatchToEngineParameters';

import { camelToSnake } from './camelToSnake';

import type { LevainBridgeDeps, LevainDevice, LevainWriteTarget } from './levainBridgeRegistration';

type LevainParamWriteState = {
    deps: LevainBridgeDeps;
    activeDevice: (deviceId: string) => LevainDevice | undefined;
    paramBatcher: RafBatcher<number>;
    pendingKeysByDevice: Map<string, Set<string>>;
    activeMacroPreviews: Set<string>;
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

function macroPreviewKey(deviceId: string, index: number): string {
    return `${deviceId}:${index}`;
}

function setMacroPreviewActive(state: LevainParamWriteState, deviceId: string, index: number, active: boolean): void {
    const key = macroPreviewKey(deviceId, index);
    if (active) {
        state.activeMacroPreviews.add(key);
    } else {
        state.activeMacroPreviews.delete(key);
    }
}

function isMacroPreviewActive(state: LevainParamWriteState, deviceId: string, index: number): boolean {
    return state.activeMacroPreviews.has(macroPreviewKey(deviceId, index));
}

function cancelPendingParameters(state: LevainParamWriteState, deviceId: string): void {
    const prefix = `${deviceId}:`;
    for (const previewKey of state.activeMacroPreviews) {
        if (previewKey.startsWith(prefix)) {
            state.activeMacroPreviews.delete(previewKey);
        }
    }
    const pendingKeys = state.pendingKeysByDevice.get(deviceId);
    if (pendingKeys) {
        for (const key of pendingKeys) {
            state.paramBatcher.cancel(key);
        }
        state.pendingKeysByDevice.delete(deviceId);
    }
}

function clearTightnessOnHumanizeAmountChange(
    deviceId: string,
    key: keyof LevainPatch,
    value: unknown,
    previousHumanize: LevainPatch['humanize'] | undefined
): void {
    if (
        key !== 'humanize' ||
        previousHumanize === undefined ||
        typeof value !== 'object' ||
        value === null ||
        !('amount' in value) ||
        typeof value.amount !== 'number' ||
        value.amount === previousHumanize.amount
    ) {
        return;
    }
    if (clearSavedLevainMacro(deviceId, 'macroTightness')) {
        const tightnessIndex = getLevainMacroIndex('macroTightness');
        setMacro(deviceId, tightnessIndex, LEVAIN_MACRO_DEFAULTS[tightnessIndex] ?? 0.5);
    }
}

function shouldSkipHumanizeAmountQueue(input: {
    deviceId: string;
    key: keyof LevainPatch;
    childKey: string;
    childVal: number;
    previousHumanize: LevainPatch['humanize'] | undefined;
}): boolean {
    const { deviceId, key, childKey, childVal, previousHumanize } = input;
    if (
        key !== 'humanize' ||
        childKey !== 'amount' ||
        previousHumanize === undefined ||
        childVal !== previousHumanize.amount
    ) {
        return false;
    }
    const savedParameters = findProjectLevainDevice(deviceId)?.parameterValues ?? {};
    return readSavedLevainMacro(savedParameters, 'macroTightness') !== undefined;
}

function queueNestedPatchParams(
    state: LevainParamWriteState,
    input: {
        deviceId: string;
        key: keyof LevainPatch;
        value: unknown;
        previousHumanize: LevainPatch['humanize'] | undefined;
    }
): void {
    const { deviceId, key, value, previousHumanize } = input;
    if (typeof value !== 'object' || value === null) {
        return;
    }
    for (const [childKey, childVal] of Object.entries(value)) {
        if (typeof childVal === 'number') {
            if (shouldSkipHumanizeAmountQueue({ deviceId, key, childKey, childVal, previousHumanize })) {
                continue;
            }
            const rustKey = `${camelToSnake(String(key))}_${camelToSnake(childKey)}`;
            queueParam(state, deviceId, rustKey, childVal);
        } else if (typeof childVal === 'boolean') {
            const rustKey = `${camelToSnake(String(key))}_${camelToSnake(childKey)}`;
            queueParam(state, deviceId, rustKey, childVal ? 1.0 : 0.0);
        }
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

    const previousHumanize = key === 'humanize' ? levainStore.value?.[deviceId]?.patch.humanize : undefined;
    setLevainParam(deviceId, key, value);
    clearTightnessOnHumanizeAmountChange(deviceId, key, value, previousHumanize);

    if (typeof value === 'number') {
        const rustKey = camelToSnake(String(key));
        queueParam(state, deviceId, rustKey, value);
        return;
    }
    queueNestedPatchParams(state, { deviceId, key, value, previousHumanize });
}

// Performance knobs write both carriers: Dynamics, Expression, and Vibrato
// send MIDI CCs, while Tone, Attack, Release, Tightness, and Space set engine
// parameters. Granular patch fields stay untouched in the store so reopening
// the panel preserves them while the macro position persists separately.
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

type SendMacroInput = {
    label: string;
    value: number;
    loadedMicPositions: readonly (MicPositionType | null)[] | null;
};

function sendMacroToEngine(state: LevainParamWriteState, target: LevainWriteTarget, input: SendMacroInput): void {
    const { label, value, loadedMicPositions } = input;
    if (label === 'Tightness') {
        setRuntimeParam(state, target, 'humanize', 1.0 - value);
        return;
    }
    if (label === 'Space') {
        sendSpaceMacro(state, target, loadedMicPositions, value);
        return;
    }
    sendEngineHeldMacro(state, target, label, value);
}

function applyMacroToEngine(state: LevainParamWriteState, deviceId: string, index: number, value: number): void {
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    const storeState = levainStore.value?.[deviceId];
    if (!storeState) {
        return;
    }
    const label = storeState.patch.macroLabels[index];
    if (label === undefined) {
        return;
    }
    sendMacroToEngine(state, target, { label, value, loadedMicPositions: storeState.loadedMicPositions });
}

function applySavedMacrosToEngine(
    state: LevainParamWriteState,
    target: LevainWriteTarget,
    patch: LevainPatch,
    savedParameters: Readonly<Record<string, number>>
): void {
    for (const label of patch.macroLabels) {
        if (label === 'Space') {
            continue;
        }
        const paramId = getLevainMacroParamId(label);
        if (paramId === undefined) {
            continue;
        }
        const savedValue = readSavedLevainMacro(savedParameters, paramId);
        if (savedValue === undefined) {
            continue;
        }
        sendMacroToEngine(state, target, { label, value: savedValue, loadedMicPositions: null });
    }
}

function applySavedSpaceMacro(
    state: LevainParamWriteState,
    deviceId: string,
    micPositions: readonly (MicPositionType | null)[]
): void {
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    const savedParameters = findProjectLevainDevice(deviceId)?.parameterValues;
    if (!savedParameters) {
        return;
    }
    const savedSpace = readSavedLevainMacro(savedParameters, 'macroSpace');
    if (savedSpace === undefined) {
        return;
    }
    sendSpaceMacro(state, target, micPositions, savedSpace);
}

function restoreMicVolumeIfIdle(
    state: LevainParamWriteState,
    target: LevainWriteTarget,
    patch: LevainPatch,
    micIndex: number
): void {
    if (micIndex === -1) {
        return;
    }
    const key = `${target.deviceId}:mic_${micIndex}_volume`;
    if (state.pendingKeysByDevice.get(target.deviceId)?.has(key)) {
        return;
    }
    const volume = patch.micPositions[micIndex]?.volume;
    if (volume !== undefined) {
        setRuntimeParam(state, target, `mic_${micIndex}_volume`, volume);
    }
}

function restoreSpaceDefault(
    state: LevainParamWriteState,
    target: LevainWriteTarget,
    patch: LevainPatch,
    loadedMicPositions: readonly (MicPositionType | null)[] | null
): void {
    const roomIndex = loadedMicPositions ? loadedMicPositions.indexOf('room') : -1;
    if (roomIndex === -1) {
        return;
    }
    const closeIndex = loadedMicPositions ? loadedMicPositions.indexOf('close') : -1;
    restoreMicVolumeIfIdle(state, target, patch, closeIndex);
    restoreMicVolumeIfIdle(state, target, patch, roomIndex);
}

type RestoreAbsentMacroInput = {
    index: number;
    patch: LevainPatch;
    savedParameters: Readonly<Record<string, number>>;
};

function restoreTightnessDefault(state: LevainParamWriteState, target: LevainWriteTarget, patch: LevainPatch): void {
    if (!state.pendingKeysByDevice.get(target.deviceId)?.has(`${target.deviceId}:humanize_amount`)) {
        setRuntimeParam(state, target, 'humanize', patch.humanize.amount);
    }
}

function restoreAbsentMacroToEngine(
    state: LevainParamWriteState,
    deviceId: string,
    input: RestoreAbsentMacroInput
): void {
    const { index, patch, savedParameters } = input;
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    const label = patch.macroLabels[index];
    if (label === undefined) {
        return;
    }
    if (label === 'Tightness') {
        restoreTightnessDefault(state, target, patch);
        return;
    }
    if (label === 'Space') {
        restoreSpaceDefault(state, target, patch, levainStore.value?.[deviceId]?.loadedMicPositions ?? null);
        return;
    }
    if (label === 'Vibrato' && savedParameters.vibratoDepth !== undefined) {
        setRuntimeParam(state, target, 'vibrato_depth', savedParameters.vibratoDepth);
        return;
    }
    sendEngineHeldMacro(state, target, label, LEVAIN_MACRO_DEFAULTS[index] ?? 0.5);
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
    sendMacroToEngine(state, target, { label, value, loadedMicPositions: storeState.loadedMicPositions });
}

type ApplyPatchMacroInput = {
    deviceId: string;
    label: string;
    value: number;
    savedParameters: Readonly<Record<string, number>>;
    applyLoadedSpace: boolean;
};

function applyPatchVibratoMacro(
    state: LevainParamWriteState,
    target: LevainWriteTarget,
    value: number,
    savedParameters: Readonly<Record<string, number>>
): void {
    const savedVibrato = readSavedLevainMacro(savedParameters, 'macroVibrato');
    const effectiveValue = savedVibrato ?? savedParameters.vibratoDepth;
    if (savedVibrato === undefined && effectiveValue !== undefined) {
        setRuntimeParam(state, target, 'vibrato_depth', effectiveValue);
        return;
    }
    sendEngineHeldMacro(state, target, 'Vibrato', effectiveValue ?? value);
}

function applyPatchMacro(state: LevainParamWriteState, target: LevainWriteTarget, input: ApplyPatchMacroInput): void {
    const { deviceId, label, value, savedParameters, applyLoadedSpace } = input;
    if (label === 'Tightness') {
        const savedTightness = readSavedLevainMacro(savedParameters, 'macroTightness');
        if (savedTightness !== undefined) {
            setRuntimeParam(state, target, 'humanize', 1.0 - savedTightness);
        }
        return;
    }
    if (label === 'Space') {
        const savedSpace = applyLoadedSpace ? readSavedLevainMacro(savedParameters, 'macroSpace') : undefined;
        if (savedSpace !== undefined) {
            sendSpaceMacro(state, target, levainStore.value?.[deviceId]?.loadedMicPositions ?? null, savedSpace);
        }
        return;
    }
    if (label === 'Vibrato') {
        applyPatchVibratoMacro(state, target, value, savedParameters);
        return;
    }
    sendEngineHeldMacro(state, target, label, value);
}

type ApplyPatchToEngineInput = {
    deviceId: string;
    patch: LevainPatch;
    savedParameters: Readonly<Record<string, number>>;
    applyLoadedSpace?: boolean;
};

/** Reflect an accepted patch without writing it back or discarding unrelated queued edits. */
function applyPatchToEngine(state: LevainParamWriteState, input: ApplyPatchToEngineInput): void {
    const { deviceId, patch, savedParameters, applyLoadedSpace = false } = input;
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
    // A saved vibrato depth drives the same engine control as the Vibrato knob and outranks it
    // unless a saved macroVibrato overrides it.
    for (const [index, value] of patch.macros.entries()) {
        const label = patch.macroLabels[index];
        if (label !== undefined) {
            applyPatchMacro(state, target, { deviceId, label, value, savedParameters, applyLoadedSpace });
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

    if (param === 'volume') {
        const storeState = levainStore.value?.[deviceId];
        const micType = storeState?.loadedMicPositions
            ? storeState.loadedMicPositions[micIndex]
            : storeState?.patch.micPositions[micIndex]?.type;
        if ((micType === 'room' || micType === 'close') && clearSavedLevainMacro(deviceId, 'macroSpace')) {
            const spaceIndex = getLevainMacroIndex('macroSpace');
            setMacro(deviceId, spaceIndex, LEVAIN_MACRO_DEFAULTS[spaceIndex] ?? 0.5);
        }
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
        activeMacroPreviews: new Set(),
    };

    return {
        setRuntimeParam: (target: LevainWriteTarget, rustKey: string, value: number) =>
            setRuntimeParam(state, target, rustKey, value),
        cancelPendingParameters: (deviceId: string) => cancelPendingParameters(state, deviceId),
        isMasterGainQueued: (deviceId: string) => isMasterGainQueued(state, deviceId),
        setMacroPreviewActive: (deviceId: string, index: number, active: boolean) =>
            setMacroPreviewActive(state, deviceId, index, active),
        isMacroPreviewActive: (deviceId: string, index: number) => isMacroPreviewActive(state, deviceId, index),
        setLevainParamWithAudio: <TKey extends keyof LevainPatch>(
            deviceId: string,
            key: TKey,
            value: LevainPatch[TKey]
        ) => setLevainParamWithAudio(state, deviceId, key, value),
        setMacroWithAudio: (deviceId: string, index: number, value: number) =>
            setMacroWithAudio(state, deviceId, index, value),
        applyMacroToEngine: (deviceId: string, index: number, value: number) =>
            applyMacroToEngine(state, deviceId, index, value),
        applySavedMacrosToEngine: (
            target: LevainWriteTarget,
            patch: LevainPatch,
            savedParameters: Readonly<Record<string, number>>
        ) => applySavedMacrosToEngine(state, target, patch, savedParameters),
        applySavedSpaceMacro: (deviceId: string, micPositions: readonly (MicPositionType | null)[]) =>
            applySavedSpaceMacro(state, deviceId, micPositions),
        restoreAbsentMacroToEngine: (
            deviceId: string,
            index: number,
            patch: LevainPatch,
            savedParameters: Readonly<Record<string, number>>
        ) => restoreAbsentMacroToEngine(state, deviceId, { index, patch, savedParameters }),
        applyPatchToEngine: (
            deviceId: string,
            patch: LevainPatch,
            savedParameters: Readonly<Record<string, number>>,
            options?: { applyLoadedSpace?: boolean }
        ) =>
            applyPatchToEngine(state, {
                deviceId,
                patch,
                savedParameters,
                applyLoadedSpace: options?.applyLoadedSpace,
            }),
        sendMicParamToEngine: (deviceId: string, micIndex: number, param: string, value: number) =>
            sendMicParamToEngine(state, { deviceId, micIndex, param, value }),
        readRegistrySizes: () =>
            Object.freeze({
                pendingKeysByDevice: state.pendingKeysByDevice.size,
                pendingParamBatches: state.paramBatcher.pendingSize,
            }),
    };
}
