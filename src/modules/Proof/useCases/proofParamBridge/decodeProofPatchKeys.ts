import {
    DEFAULT_PATCH,
    PROOF_PATCH_RANGES,
    type DitherMode,
    type ProofPatch,
} from '../../models/ProofPatch';
import { isValidDynCrossoverFreqs } from '../../services/isValidDynCrossoverFreqs';

type NumberRange = readonly [min: number, max: number];
type EqBand = ProofPatch['eqBands'][number];
type DynBand = ProofPatch['dynBands'][number];
type ExcBand = ProofPatch['excBands'][number];

const DYN_XOVER_PARAM_IDS = ['dyn_xover0', 'dyn_xover1', 'dyn_xover2'] as const;
const EQ_FIELDS = ['freq', 'gain', 'q', 'type', 'channel', 'enabled'] as const;
const DYN_FIELDS = ['threshold', 'ratio', 'attack', 'release', 'knee', 'makeup', 'auto_makeup', 'bypass'] as const;
const EXC_FIELDS = ['type', 'drive', 'blend', 'enabled'] as const;

type DecodeFieldTarget = {
    values: Readonly<Record<string, number>>;
    key: string;
    range: NumberRange;
    fallback: number;
};

function decodeNumber({ values, key, range: [min, max], fallback }: DecodeFieldTarget): number | null {
    if (!Object.hasOwn(values, key)) {
        return fallback;
    }
    const value = values[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function decodeInteger({ values, key, range: [min, max], fallback }: DecodeFieldTarget): number | null {
    if (!Object.hasOwn(values, key)) {
        return fallback;
    }
    const value = values[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function decodeBoolean(values: Readonly<Record<string, number>>, key: string, fallback: boolean): boolean | null {
    if (!Object.hasOwn(values, key)) {
        return fallback;
    }
    const value = values[key];
    if (value === 1) {
        return true;
    }
    return value === 0 ? false : null;
}

function decodeDitherMode(values: Readonly<Record<string, number>>, fallback: DitherMode): DitherMode | null {
    if (!Object.hasOwn(values, 'dither_mode')) {
        return fallback;
    }
    const value = values.dither_mode;
    if (value === 0) {
        return 'off';
    }
    if (value === 1) {
        return 'tpdf';
    }
    return value === 2 ? 'noise_shaped' : null;
}

function decodeDitherBits(values: Readonly<Record<string, number>>, fallback: number): number | null {
    const bits = decodeInteger({
        values,
        key: 'dither_bits',
        range: PROOF_PATCH_RANGES.ditherBits,
        fallback,
    });
    return bits === 16 || bits === 24 ? bits : null;
}

function decodeEqField(
    values: Readonly<Record<string, number>>,
    index: number,
    field: (typeof EQ_FIELDS)[number],
    band: EqBand
): boolean {
    const def = DEFAULT_PATCH.eqBands[index];
    if (!def) {
        return false;
    }
    const key = `eq_band${index}_${field}`;
    if (field === 'enabled') {
        const next = decodeBoolean(values, key, def.enabled);
        if (next === null || next === band.enabled) {
            return false;
        }
        band.enabled = next;
        return true;
    }
    if (field === 'type' || field === 'channel') {
        const next = decodeInteger({ values, key, range: PROOF_PATCH_RANGES.eqBand[field], fallback: def[field] });
        if (next === null || next === band[field]) {
            return false;
        }
        band[field] = next;
        return true;
    }
    const next = decodeNumber({ values, key, range: PROOF_PATCH_RANGES.eqBand[field], fallback: def[field] });
    if (next === null || Object.is(next, band[field])) {
        return false;
    }
    band[field] = next;
    return true;
}

function decodeDynField(
    values: Readonly<Record<string, number>>,
    index: number,
    field: (typeof DYN_FIELDS)[number],
    band: DynBand
): boolean {
    const def = DEFAULT_PATCH.dynBands[index];
    if (!def) {
        return false;
    }
    const key = `dyn_band${index}_${field}`;
    if (field === 'auto_makeup' || field === 'bypass') {
        const targetField = field === 'auto_makeup' ? 'autoMakeup' : 'bypassed';
        const next = decodeBoolean(values, key, def[targetField]);
        if (next === null || next === band[targetField]) {
            return false;
        }
        band[targetField] = next;
        return true;
    }
    const next = decodeNumber({ values, key, range: PROOF_PATCH_RANGES.dynBand[field], fallback: def[field] });
    if (next === null || Object.is(next, band[field])) {
        return false;
    }
    band[field] = next;
    return true;
}

function decodeExcField(
    values: Readonly<Record<string, number>>,
    index: number,
    field: (typeof EXC_FIELDS)[number],
    band: ExcBand
): boolean {
    const def = DEFAULT_PATCH.excBands[index];
    if (!def) {
        return false;
    }
    const key = `exc_band${index}_${field}`;
    if (field === 'enabled') {
        const next = decodeBoolean(values, key, def.enabled);
        if (next === null || next === band.enabled) {
            return false;
        }
        band.enabled = next;
        return true;
    }
    if (field === 'type') {
        const next = decodeInteger({ values, key, range: PROOF_PATCH_RANGES.excBand.type, fallback: def.type });
        if (next === null || next === band.type) {
            return false;
        }
        band.type = next;
        return true;
    }
    const next = decodeNumber({ values, key, range: PROOF_PATCH_RANGES.excBand[field], fallback: def[field] });
    if (next === null || Object.is(next, band[field])) {
        return false;
    }
    band[field] = next;
    return true;
}

const SCALAR_NUMBER_FIELDS = [
    ['input_gain', 'inputGain', PROOF_PATCH_RANGES.inputGain],
    ['output_gain', 'outputGain', PROOF_PATCH_RANGES.outputGain],
    ['img_mono_bass_freq', 'imgMonoBassFreq', PROOF_PATCH_RANGES.imgMonoBassFreq],
    ['lim_release', 'limRelease', PROOF_PATCH_RANGES.limRelease],
    ['lim_lookahead', 'limLookahead', PROOF_PATCH_RANGES.limLookahead],
] as const;

const SCALAR_BOOL_FIELDS = [
    ['eq_bypass', 'eqBypassed'],
    ['dyn_bypass', 'dynBypassed'],
    ['img_bypass', 'imgBypassed'],
    ['img_auto_mono_bass', 'imgAutoMonoBass'],
    ['exc_bypass', 'excBypassed'],
    ['lim_bypass', 'limBypassed'],
] as const;

function decodeScalarNumbers(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    for (const [paramId, patchKey, range] of SCALAR_NUMBER_FIELDS) {
        if (!keys.has(paramId)) {
            continue;
        }
        const next = decodeNumber({ values, key: paramId, range, fallback: DEFAULT_PATCH[patchKey] });
        if (next !== null && !Object.is(currentPatch[patchKey], next)) {
            delta[patchKey] = next;
        }
    }
}

function decodeScalarBools(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    for (const [paramId, patchKey] of SCALAR_BOOL_FIELDS) {
        if (!keys.has(paramId)) {
            continue;
        }
        const next = decodeBoolean(values, paramId, DEFAULT_PATCH[patchKey]);
        if (next !== null && currentPatch[patchKey] !== next) {
            delta[patchKey] = next;
        }
    }
}

function decodeScalarDither(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    if (keys.has('dither_mode')) {
        const next = decodeDitherMode(values, DEFAULT_PATCH.ditherMode);
        if (next !== null && currentPatch.ditherMode !== next) {
            delta.ditherMode = next;
        }
    }
    if (keys.has('dither_bits')) {
        const next = decodeDitherBits(values, DEFAULT_PATCH.ditherBits);
        if (next !== null && currentPatch.ditherBits !== next) {
            delta.ditherBits = next;
        }
    }
}

function decodeEqChanges(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    let changed = false;
    const bands = currentPatch.eqBands.map((band) => Object.assign({}, band));
    for (const [index, band] of bands.entries()) {
        for (const field of EQ_FIELDS) {
            if (keys.has(`eq_band${index}_${field}`) && decodeEqField(values, index, field, band)) {
                changed = true;
            }
        }
    }
    if (changed) {
        delta.eqBands = bands;
    }
}

function decodeDynChanges(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    let changed = false;
    const bands = currentPatch.dynBands.map((band) => Object.assign({}, band));
    for (const [index, band] of bands.entries()) {
        for (const field of DYN_FIELDS) {
            if (keys.has(`dyn_band${index}_${field}`) && decodeDynField(values, index, field, band)) {
                changed = true;
            }
        }
    }
    if (changed) {
        delta.dynBands = bands;
    }
}

function decodeImagerChanges(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    let changed = false;
    const widths: ProofPatch['imgBandWidth'] = [...currentPatch.imgBandWidth];
    for (const [index, defaultWidth] of DEFAULT_PATCH.imgBandWidth.entries()) {
        const key = `img_width${index}`;
        if (!keys.has(key)) {
            continue;
        }
        const next = decodeNumber({ values, key, range: PROOF_PATCH_RANGES.imgBandWidth, fallback: defaultWidth });
        if (next !== null && !Object.is(widths[index], next)) {
            widths[index] = next;
            changed = true;
        }
    }
    if (changed) {
        delta.imgBandWidth = widths;
    }
}

function decodeExcChanges(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    let changed = false;
    const bands = currentPatch.excBands.map((band) => Object.assign({}, band));
    for (const [index, band] of bands.entries()) {
        for (const field of EXC_FIELDS) {
            if (keys.has(`exc_band${index}_${field}`) && decodeExcField(values, index, field, band)) {
                changed = true;
            }
        }
    }
    if (changed) {
        delta.excBands = bands;
    }
}

function decodeDynCrossoverChanges(
    values: Readonly<Record<string, number>>,
    keys: ReadonlySet<string>,
    currentPatch: ProofPatch,
    delta: Partial<ProofPatch>
): void {
    if (!DYN_XOVER_PARAM_IDS.some((key) => keys.has(key))) {
        return;
    }
    const f0 = decodeNumber({
        values,
        key: 'dyn_xover0',
        range: PROOF_PATCH_RANGES.dynCrossoverFreq,
        fallback: DEFAULT_PATCH.dynCrossoverFreqs[0],
    });
    const f1 = decodeNumber({
        values,
        key: 'dyn_xover1',
        range: PROOF_PATCH_RANGES.dynCrossoverFreq,
        fallback: DEFAULT_PATCH.dynCrossoverFreqs[1],
    });
    const f2 = decodeNumber({
        values,
        key: 'dyn_xover2',
        range: PROOF_PATCH_RANGES.dynCrossoverFreq,
        fallback: DEFAULT_PATCH.dynCrossoverFreqs[2],
    });
    if (f0 === null || f1 === null || f2 === null) {
        return;
    }
    const freqs: ProofPatch['dynCrossoverFreqs'] = [f0, f1, f2];
    if (!isValidDynCrossoverFreqs(freqs)) {
        return;
    }
    if (freqs.some((value, index) => !Object.is(value, currentPatch.dynCrossoverFreqs[index]))) {
        delta.dynCrossoverFreqs = freqs;
    }
}

export type DecodeProofPatchKeysInput = {
    values: Readonly<Record<string, number>>;
    keys: ReadonlySet<string>;
    currentPatch: ProofPatch;
};

export function decodeProofPatchKeys({ values, keys, currentPatch }: DecodeProofPatchKeysInput): Partial<ProofPatch> {
    if (keys.size === 0) {
        return {};
    }
    const delta: Partial<ProofPatch> = {};
    decodeScalarNumbers(values, keys, currentPatch, delta);
    decodeScalarBools(values, keys, currentPatch, delta);
    decodeScalarDither(values, keys, currentPatch, delta);
    decodeEqChanges(values, keys, currentPatch, delta);
    decodeDynChanges(values, keys, currentPatch, delta);
    decodeImagerChanges(values, keys, currentPatch, delta);
    decodeExcChanges(values, keys, currentPatch, delta);
    decodeDynCrossoverChanges(values, keys, currentPatch, delta);
    return delta;
}
