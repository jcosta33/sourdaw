import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';

import { DEFAULT_PATCH, PROOF_PATCH_RANGES, type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import { ditherModeToInt } from '../../services/ditherModeToInt';
import { getProofPatchParameterValues } from '../../services/getProofPatchParameterValues';
import { isValidDynCrossoverFreqs } from '../../services/isValidDynCrossoverFreqs';
import { isValidProofChainOrder } from '../../services/isValidProofChainOrder';
import { isValidProofPatch } from '../../services/isValidProofPatch';
import { getProofState } from '../../stores/proofStore';

import { bridges } from './helpers';
import { proofParamCommit, type ProofParamWrite } from './proofParamCommit';
import { rehydrateRestoredPatch } from './rehydrateRestoredPatch';

type OtherProofPatchEdit = Exclude<ProofPatchEdit, { key: 'limCeiling' }>;
type SectionProofPatchEdit = Extract<
    OtherProofPatchEdit,
    { key: 'eqBands' | 'dynCrossoverFreqs' | 'dynBands' | 'imgBandWidth' | 'excBands' | 'chainOrder' }
>;
type SetProofParamWithPatchInput = OtherProofPatchEdit & {
    deviceId: string;
    onCommitted?: () => void;
};

type GetMappedScalarParamOutput = {
    name: string;
    value: number;
} | null;

const DEFAULT_PARAMETER_VALUES = getProofPatchParameterValues(DEFAULT_PATCH);

const PROOF_EDIT_LABELS: Record<OtherProofPatchEdit['key'], string> = {
    inputGain: 'Set Proof input gain',
    outputGain: 'Set Proof output gain',
    eqBypassed: 'Toggle Proof EQ bypass',
    dynBypassed: 'Toggle Proof dynamics bypass',
    imgBypassed: 'Toggle Proof imager bypass',
    imgAutoMonoBass: 'Toggle Proof auto mono bass',
    imgMonoBassFreq: 'Set Proof mono bass frequency',
    excBypassed: 'Toggle Proof exciter bypass',
    limBypassed: 'Toggle Proof limiter bypass',
    limRelease: 'Set Proof limiter release',
    limLookahead: 'Set Proof limiter lookahead',
    ditherMode: 'Set Proof dither mode',
    ditherBits: 'Set Proof dither bit depth',
    eqBands: 'Edit Proof EQ',
    dynCrossoverFreqs: 'Edit Proof dynamics crossovers',
    dynBands: 'Edit Proof dynamics',
    imgBandWidth: 'Edit Proof imager width',
    excBands: 'Edit Proof exciter',
    chainOrder: 'Reorder Proof signal chain',
};

function setObjectField<ObjectType extends object, Key extends keyof ObjectType>(
    object: ObjectType,
    key: Key,
    value: ObjectType[Key]
): void {
    object[key] = value;
}

function mergeChangedBands<Item extends object, Change extends { bandIndex: number; field: keyof Item }>(
    current: readonly Item[],
    requested: readonly Item[],
    changes: readonly Change[]
): { value: Item[]; changedParams: Change[] } {
    const value = current.map((item) => ({ ...item }));
    const changedParams = changes.flatMap((change) => {
        const currentBand = value[change.bandIndex];
        const requestedBand = requested[change.bandIndex];
        if (!currentBand || !requestedBand || Object.is(currentBand[change.field], requestedBand[change.field])) {
            return [];
        }
        setObjectField(currentBand, change.field, requestedBand[change.field]);
        return [change];
    });
    return { value, changedParams };
}

function mergeChangedTriple(
    current: readonly [number, number, number],
    requested: readonly [number, number, number],
    changes: readonly number[]
): { value: [number, number, number]; changedIndices: number[] } {
    const value: [number, number, number] = [current[0], current[1], current[2]];
    const changedIndices = changes.flatMap((index) => {
        if ((index !== 0 && index !== 1 && index !== 2) || Object.is(value[index], requested[index])) {
            return [];
        }
        value[index] = requested[index];
        return [index];
    });
    return { value, changedIndices };
}

function mergeChangedQuad(
    current: readonly [number, number, number, number],
    requested: readonly [number, number, number, number],
    changes: readonly number[]
): { value: [number, number, number, number]; changedIndices: number[] } {
    const value: [number, number, number, number] = [current[0], current[1], current[2], current[3]];
    const changedIndices = changes.flatMap((index) => {
        if ((index !== 0 && index !== 1 && index !== 2 && index !== 3) || Object.is(value[index], requested[index])) {
            return [];
        }
        value[index] = requested[index];
        return [index];
    });
    return { value, changedIndices };
}

function isSectionProofPatchEdit(input: OtherProofPatchEdit): input is SectionProofPatchEdit {
    return (
        input.key === 'eqBands' ||
        input.key === 'dynCrossoverFreqs' ||
        input.key === 'dynBands' ||
        input.key === 'imgBandWidth' ||
        input.key === 'excBands' ||
        input.key === 'chainOrder'
    );
}

function getSectionParams(input: SectionProofPatchEdit): ProofParamWrite[] {
    switch (input.key) {
        case 'eqBands':
            return input.value.flatMap((band, index) => [
                { paramId: `eq_band${index}_freq`, value: band.freq },
                { paramId: `eq_band${index}_gain`, value: band.gain },
                { paramId: `eq_band${index}_q`, value: band.q },
                { paramId: `eq_band${index}_type`, value: band.type },
                { paramId: `eq_band${index}_channel`, value: band.channel },
                { paramId: `eq_band${index}_enabled`, value: toEngineValue(band.enabled) },
            ]);
        case 'dynCrossoverFreqs':
            return input.value.map((value, index) => ({ paramId: `dyn_xover${index}`, value }));
        case 'dynBands':
            return input.value.flatMap((band, index) => [
                { paramId: `dyn_band${index}_threshold`, value: band.threshold },
                { paramId: `dyn_band${index}_ratio`, value: band.ratio },
                { paramId: `dyn_band${index}_attack`, value: band.attack },
                { paramId: `dyn_band${index}_release`, value: band.release },
                { paramId: `dyn_band${index}_knee`, value: band.knee },
                { paramId: `dyn_band${index}_makeup`, value: band.makeup },
                { paramId: `dyn_band${index}_auto_makeup`, value: toEngineValue(band.autoMakeup) },
                { paramId: `dyn_band${index}_bypass`, value: toEngineValue(band.bypassed) },
            ]);
        case 'imgBandWidth':
            return input.value.map((value, index) => ({ paramId: `img_width${index}`, value }));
        case 'excBands':
            return input.value.flatMap((band, index) => [
                { paramId: `exc_band${index}_type`, value: band.type },
                { paramId: `exc_band${index}_drive`, value: band.drive },
                { paramId: `exc_band${index}_blend`, value: band.blend },
                { paramId: `exc_band${index}_enabled`, value: toEngineValue(band.enabled) },
            ]);
        case 'chainOrder':
            return input.value.map((value, index) => ({ paramId: `chain_order_${index}`, value }));
    }
    return [];
}

function toEngineValue(value: number | boolean): number {
    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }
    return value;
}

function getDynBandFieldName(
    field: 'threshold' | 'ratio' | 'attack' | 'release' | 'knee' | 'makeup' | 'autoMakeup' | 'bypassed'
): string {
    if (field === 'autoMakeup') {
        return 'auto_makeup';
    }
    return field === 'bypassed' ? 'bypass' : field;
}

function getChangedBandWrites<Band extends object>(
    prefix: string,
    bands: readonly Band[],
    changes: readonly { bandIndex: number; field: keyof Band }[],
    formatField: (field: keyof Band) => string
): ProofParamWrite[] {
    return changes.flatMap(({ bandIndex, field }) => {
        const band = bands[bandIndex];
        if (!band) {
            return [];
        }
        const raw = band[field];
        if (typeof raw !== 'number' && typeof raw !== 'boolean') {
            return [];
        }
        return [{ paramId: `${prefix}${bandIndex}_${formatField(field)}`, value: toEngineValue(raw) }];
    });
}

function getChangedIndexedWrites(
    prefix: string,
    values: readonly number[],
    indices: readonly number[]
): ProofParamWrite[] {
    return indices.flatMap((index) => {
        const value = values[index];
        return value === undefined ? [] : [{ paramId: `${prefix}${index}`, value }];
    });
}

type NormalizedChangedAggregateEdit = {
    patch: Partial<ProofPatch>;
    writes: ProofParamWrite[];
    isTransient: boolean;
    valid: boolean;
};

function normalizeChangedAggregateEdit(
    input: OtherProofPatchEdit,
    patch: ProofPatch
): NormalizedChangedAggregateEdit | null {
    if (!('changedParams' in input) || input.changedParams === undefined) {
        return null;
    }
    const isTransient = input.isTransient === true;
    switch (input.key) {
        case 'eqBands': {
            const { value, changedParams } = mergeChangedBands(patch.eqBands, input.value, input.changedParams);
            return {
                patch: { eqBands: value },
                writes: getChangedBandWrites('eq_band', value, changedParams, String),
                isTransient,
                valid: true,
            };
        }
        case 'dynCrossoverFreqs': {
            const { value, changedIndices } = mergeChangedTriple(
                patch.dynCrossoverFreqs,
                input.value,
                input.changedParams.map(({ crossoverIndex }) => crossoverIndex)
            );
            return {
                patch: { dynCrossoverFreqs: value },
                writes: getChangedIndexedWrites('dyn_xover', value, changedIndices),
                isTransient,
                valid: isValidDynCrossoverFreqs(value),
            };
        }
        case 'dynBands': {
            const { value, changedParams } = mergeChangedBands(patch.dynBands, input.value, input.changedParams);
            return {
                patch: { dynBands: value },
                writes: getChangedBandWrites('dyn_band', value, changedParams, getDynBandFieldName),
                isTransient,
                valid: true,
            };
        }
        case 'imgBandWidth': {
            const { value, changedIndices } = mergeChangedQuad(
                patch.imgBandWidth,
                input.value,
                input.changedParams.map(({ bandIndex }) => bandIndex)
            );
            return {
                patch: { imgBandWidth: value },
                writes: getChangedIndexedWrites('img_width', value, changedIndices),
                isTransient,
                valid: true,
            };
        }
        case 'excBands': {
            const { value, changedParams } = mergeChangedBands(patch.excBands, input.value, input.changedParams);
            return {
                patch: { excBands: value },
                writes: getChangedBandWrites('exc_band', value, changedParams, String),
                isTransient,
                valid: true,
            };
        }
    }
    return null;
}

function getMappedScalarParam(input: OtherProofPatchEdit): GetMappedScalarParamOutput {
    switch (input.key) {
        case 'inputGain':
            return { name: 'input_gain', value: input.value };
        case 'outputGain':
            return { name: 'output_gain', value: input.value };
        case 'eqBypassed':
            return { name: 'eq_bypass', value: input.value ? 1 : 0 };
        case 'dynBypassed':
            return { name: 'dyn_bypass', value: input.value ? 1 : 0 };
        case 'imgBypassed':
            return { name: 'img_bypass', value: input.value ? 1 : 0 };
        case 'excBypassed':
            return { name: 'exc_bypass', value: input.value ? 1 : 0 };
        case 'limBypassed':
            return { name: 'lim_bypass', value: input.value ? 1 : 0 };
        case 'limRelease':
            return { name: 'lim_release', value: input.value };
        case 'limLookahead':
            return { name: 'lim_lookahead', value: input.value };
        case 'imgAutoMonoBass':
            return { name: 'img_auto_mono_bass', value: input.value ? 1 : 0 };
        case 'imgMonoBassFreq':
            return { name: 'img_mono_bass_freq', value: input.value };
        case 'ditherMode':
            return { name: 'dither_mode', value: ditherModeToInt(input.value) };
        case 'ditherBits':
            return { name: 'dither_bits', value: input.value };
        case 'chainOrder':
        case 'eqBands':
        case 'dynCrossoverFreqs':
        case 'dynBands':
        case 'imgBandWidth':
        case 'excBands':
            return null;
    }
    return null;
}

function readCommittedParameterValues(deviceId: string, trackId: string): Readonly<Record<string, number>> {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    return device?.parameterValues ?? {};
}

function validateDynCrossoversFromValues(values: Readonly<Record<string, number>>): boolean {
    const [min, max] = PROOF_PATCH_RANGES.dynCrossoverFreq;
    const f0 = values.dyn_xover0 ?? DEFAULT_PATCH.dynCrossoverFreqs[0];
    const f1 = values.dyn_xover1 ?? DEFAULT_PATCH.dynCrossoverFreqs[1];
    const f2 = values.dyn_xover2 ?? DEFAULT_PATCH.dynCrossoverFreqs[2];
    return (
        Number.isFinite(f0) &&
        Number.isFinite(f1) &&
        Number.isFinite(f2) &&
        f0 >= min &&
        f2 <= max &&
        isValidDynCrossoverFreqs([f0, f1, f2])
    );
}

function validateChainOrderFromValues(values: Readonly<Record<string, number>>): boolean {
    return isValidProofChainOrder([
        values.chain_order_0 ?? DEFAULT_PATCH.chainOrder[0],
        values.chain_order_1 ?? DEFAULT_PATCH.chainOrder[1],
        values.chain_order_2 ?? DEFAULT_PATCH.chainOrder[2],
        values.chain_order_3 ?? DEFAULT_PATCH.chainOrder[3],
        values.chain_order_4 ?? DEFAULT_PATCH.chainOrder[4],
    ]);
}

function diffSectionWrites(
    deviceId: string,
    writes: readonly ProofParamWrite[],
    committedValues: Readonly<Record<string, number>>
): ProofParamWrite[] {
    return writes.filter(({ paramId, value }) => {
        let baseline = DEFAULT_PARAMETER_VALUES[paramId];
        if (Object.hasOwn(committedValues, paramId)) {
            baseline = committedValues[paramId];
        }
        return !Object.is(baseline, value) || proofParamCommit.heldRuntimeOwner(deviceId, paramId) !== undefined;
    });
}

function dispatchNormalizedAggregateEdit(
    input: SetProofParamWithPatchInput,
    currentPatch: ProofPatch,
    normalized: NormalizedChangedAggregateEdit
): void {
    const nextPatch: ProofPatch = { ...currentPatch, ...normalized.patch };
    if (!normalized.valid || !isValidProofPatch(nextPatch)) {
        return;
    }
    if (normalized.isTransient) {
        proofParamCommit.preview({
            deviceId: input.deviceId,
            groupKey: input.key,
            writes: normalized.writes,
            patchDelta: normalized.patch,
        });
        return;
    }
    void proofParamCommit.commit({
        deviceId: input.deviceId,
        groupKey: input.key,
        writes: normalized.writes,
        label: PROOF_EDIT_LABELS[input.key],
        validateBeforeCommit: input.key === 'dynCrossoverFreqs' ? validateDynCrossoversFromValues : undefined,
        onCommitted: input.onCommitted,
    });
}

function dispatchFullSectionOrScalarEdit(
    input: SetProofParamWithPatchInput,
    trackId: string,
    currentPatch: ProofPatch
): void {
    const { deviceId, key, value } = input;
    if (!isValidProofPatch({ ...currentPatch, [key]: value })) {
        return;
    }
    if (input.key === 'chainOrder') {
        void proofParamCommit.commit({
            deviceId,
            groupKey: 'chainOrder',
            writes: getSectionParams(input),
            label: PROOF_EDIT_LABELS.chainOrder,
            validateBeforeCommit: validateChainOrderFromValues,
            chainOrder: input.value,
            forceWriteAllKeys: true,
            onCommitted: input.onCommitted,
        });
        return;
    }
    const mappedParam = getMappedScalarParam(input);
    let fullWrites: ProofParamWrite[];
    if (mappedParam) {
        fullWrites = [{ paramId: mappedParam.name, value: mappedParam.value }];
    } else if (isSectionProofPatchEdit(input)) {
        fullWrites = getSectionParams(input);
    } else {
        fullWrites = [];
    }

    if (input.isTransient) {
        let previewWrites = fullWrites;
        if (!mappedParam) {
            previewWrites = diffSectionWrites(deviceId, fullWrites, readCommittedParameterValues(deviceId, trackId));
        }
        proofParamCommit.preview({ deviceId, groupKey: key, writes: previewWrites, patchDelta: { [key]: value } });
        return;
    }
    void proofParamCommit.commit({
        deviceId,
        groupKey: key,
        writes: fullWrites,
        label: PROOF_EDIT_LABELS[key],
        validateBeforeCommit: key === 'dynCrossoverFreqs' ? validateDynCrossoversFromValues : undefined,
        onCommitted: input.onCommitted,
    });
}

/** Set a patch parameter through preview or undoable command commit. */
export function setProofParamWithPatch(input: SetProofParamWithPatchInput): void {
    const target = resolveEligibleDeviceWriteTarget(input.deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    if (!bridges.has(input.deviceId)) {
        rehydrateRestoredPatch(input.deviceId);
    }
    const currentPatch = getProofState(input.deviceId).patch;
    const normalizedAggregate = normalizeChangedAggregateEdit(input, currentPatch);
    if (normalizedAggregate) {
        dispatchNormalizedAggregateEdit(input, currentPatch, normalizedAggregate);
        return;
    }
    dispatchFullSectionOrScalarEdit(input, target.trackId, currentPatch);
}
