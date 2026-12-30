import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type BacteriaBand, DEFAULT_BAND } from '../../models/BacteriaPatch';

/** How a knob's value is written under it. A share runs 0 to 1, a percent 0 to 100. */
export type BacteriaReading =
    | 'share'
    | 'signed-share'
    | 'percent'
    | 'hertz'
    | 'signed-hertz'
    | 'milliseconds'
    | 'per-second'
    | 'semitones'
    | 'divider'
    | 'plain';

type BacteriaBandKnobSpec = {
    label: string;
    min: number;
    max: number;
    step: number;
    /** 1 where the engine cuts the value to a whole number. */
    fineStep?: 1;
    defaultValue: number;
    reading: BacteriaReading;
    scale?: 'log';
    /** The value arc starts from the middle. */
    bipolar?: true;
};

const BAND_KNOB_ROWS = {
    drive: { min: 0, max: 100, step: 1, label: 'Drive', reading: 'percent', defaultValue: DEFAULT_BAND.drive },
    asymmetry: {
        min: -1,
        max: 1,
        step: 0.01,
        label: 'Asymmetry',
        reading: 'signed-share',
        bipolar: true,
        defaultValue: DEFAULT_BAND.asymmetry,
    },
    foldbackThreshold: {
        min: 0.1,
        max: 1,
        step: 0.01,
        label: 'Threshold',
        reading: 'share',
        defaultValue: DEFAULT_BAND.foldbackThreshold,
    },
    bitDepth: {
        min: 1,
        max: 24,
        step: 1,
        fineStep: 1,
        label: 'Bits',
        reading: 'plain',
        defaultValue: DEFAULT_BAND.bitDepth,
    },
    sampleRateReduce: {
        min: 1,
        max: 64,
        step: 1,
        fineStep: 1,
        label: 'Rate divide',
        reading: 'divider',
        defaultValue: DEFAULT_BAND.sampleRateReduce,
    },
    tubeBias: { min: 0, max: 1, step: 0.01, label: 'Bias', reading: 'share', defaultValue: DEFAULT_BAND.tubeBias },
    filterCutoff: {
        min: MIN_AUDIBLE_FREQ_HZ,
        max: MAX_AUDIBLE_FREQ_HZ,
        step: 1,
        label: 'Cutoff',
        reading: 'hertz',
        scale: 'log',
        defaultValue: DEFAULT_BAND.filterCutoff,
    },
    filterResonance: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Resonance',
        reading: 'share',
        defaultValue: DEFAULT_BAND.filterResonance,
    },
    filterEnvAmount: {
        min: -1,
        max: 1,
        step: 0.01,
        label: 'Envelope',
        reading: 'signed-share',
        bipolar: true,
        defaultValue: DEFAULT_BAND.filterEnvAmount,
    },
    filterEnvAttack: {
        min: 0.1,
        max: 500,
        step: 0.1,
        label: 'Attack',
        reading: 'milliseconds',
        scale: 'log',
        defaultValue: DEFAULT_BAND.filterEnvAttack,
    },
    filterEnvRelease: {
        min: 1,
        max: 5000,
        step: 1,
        label: 'Release',
        reading: 'milliseconds',
        scale: 'log',
        defaultValue: DEFAULT_BAND.filterEnvRelease,
    },
    chorusRate: {
        min: 0.01,
        max: 20,
        step: 0.01,
        label: 'Rate',
        reading: 'hertz',
        scale: 'log',
        defaultValue: DEFAULT_BAND.chorusRate,
    },
    chorusDepth: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Depth',
        reading: 'share',
        defaultValue: DEFAULT_BAND.chorusDepth,
    },
    chorusFeedback: {
        min: -1,
        max: 1,
        step: 0.01,
        label: 'Feedback',
        reading: 'signed-share',
        bipolar: true,
        defaultValue: DEFAULT_BAND.chorusFeedback,
    },
    chorusMix: { min: 0, max: 1, step: 0.01, label: 'Mix', reading: 'share', defaultValue: DEFAULT_BAND.chorusMix },
    phaserRate: {
        min: 0.01,
        max: 10,
        step: 0.01,
        label: 'Rate',
        reading: 'hertz',
        scale: 'log',
        defaultValue: DEFAULT_BAND.phaserRate,
    },
    phaserDepth: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Depth',
        reading: 'share',
        defaultValue: DEFAULT_BAND.phaserDepth,
    },
    phaserFeedback: {
        min: -1,
        max: 1,
        step: 0.01,
        label: 'Feedback',
        reading: 'signed-share',
        bipolar: true,
        defaultValue: DEFAULT_BAND.phaserFeedback,
    },
    phaserMix: { min: 0, max: 1, step: 0.01, label: 'Mix', reading: 'share', defaultValue: DEFAULT_BAND.phaserMix },
    grainSize: {
        min: 10,
        max: 500,
        step: 1,
        label: 'Size',
        reading: 'milliseconds',
        scale: 'log',
        defaultValue: DEFAULT_BAND.grainSize,
    },
    grainDensity: {
        min: 1,
        max: 100,
        step: 1,
        label: 'Density',
        reading: 'per-second',
        defaultValue: DEFAULT_BAND.grainDensity,
    },
    grainPosOffset: {
        min: 0,
        max: 2000,
        step: 1,
        label: 'Offset',
        reading: 'milliseconds',
        defaultValue: DEFAULT_BAND.grainPosOffset,
    },
    grainPitch: {
        min: -24,
        max: 24,
        step: 0.1,
        label: 'Pitch',
        reading: 'semitones',
        bipolar: true,
        defaultValue: DEFAULT_BAND.grainPitch,
    },
    grainMix: { min: 0, max: 1, step: 0.01, label: 'Mix', reading: 'share', defaultValue: DEFAULT_BAND.grainMix },
    spectralBlur: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Blur',
        reading: 'share',
        defaultValue: DEFAULT_BAND.spectralBlur,
    },
    spectralMix: { min: 0, max: 1, step: 0.01, label: 'Mix', reading: 'share', defaultValue: DEFAULT_BAND.spectralMix },
    freqShiftHz: {
        min: -1000,
        max: 1000,
        step: 0.1,
        label: 'Shift',
        reading: 'signed-hertz',
        bipolar: true,
        defaultValue: DEFAULT_BAND.freqShiftHz,
    },
    freqShiftMix: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Mix',
        reading: 'share',
        defaultValue: DEFAULT_BAND.freqShiftMix,
    },
    lofiAmount: {
        min: 0,
        max: 100,
        step: 1,
        label: 'Amount',
        reading: 'percent',
        defaultValue: DEFAULT_BAND.lofiAmount,
    },
    codecArtifact: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Codec',
        reading: 'share',
        defaultValue: DEFAULT_BAND.codecArtifact,
    },
    convolutionMix: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Mix',
        reading: 'share',
        defaultValue: DEFAULT_BAND.convolutionMix,
    },
    convolutionSeparation: {
        min: 0,
        max: 1,
        step: 0.01,
        label: 'Spread',
        reading: 'share',
        defaultValue: DEFAULT_BAND.convolutionSeparation,
    },
} satisfies Partial<Record<keyof BacteriaBand, BacteriaBandKnobSpec>>;

export type BacteriaBandKnobKey = keyof typeof BAND_KNOB_ROWS;

export const BACTERIA_BAND_KNOBS: Readonly<Record<BacteriaBandKnobKey, BacteriaBandKnobSpec>> = BAND_KNOB_ROWS;

/** Why a knob has no effect on this band right now, or null while it has one. */
export function getBacteriaBandKnobReason(
    moduleId: string,
    key: BacteriaBandKnobKey,
    band: BacteriaBand
): string | null {
    switch (key) {
        case 'bitDepth':
        case 'sampleRateReduce':
            return getCrushKnobReason(moduleId, key, band);
        case 'foldbackThreshold':
            return band.distortionMode === 'foldback' ? null : 'Used by Foldback';
        case 'tubeBias':
            return band.distortionMode === 'tube' ? null : 'Used by Tube';
        case 'filterEnvAmount':
            return band.filterMode === 'comb' ? 'Not used by Comb' : null;
        case 'filterEnvAttack':
        case 'filterEnvRelease':
            return getEnvelopeTimeReason(band);
        case 'spectralBlur':
            return band.spectralFreeze ? 'Needs Freeze off' : null;
        case 'convolutionMix':
        case 'convolutionSeparation':
            return band.convolutionIr === '' ? 'Needs a body' : null;
        default:
            return null;
    }
}

function getEnvelopeTimeReason(band: BacteriaBand): string | null {
    if (band.filterMode === 'comb') {
        return 'Not used by Comb';
    }
    return band.filterEnvAmount === 0 ? 'Needs some Envelope' : null;
}

type CrushKnobKey = 'bitDepth' | 'sampleRateReduce';

/** Bits and Rate divide are one value each, played by Drive's Bitcrush and by Lo-Fi. */
function getCrushKnobReason(moduleId: string, key: CrushKnobKey, band: BacteriaBand): string | null {
    const lofiNeed = getLofiNeed(key, band);
    const bitcrushChosen = band.distortionMode === 'bitcrush';
    if (moduleId === 'lofi') {
        return band.distortionEnabled && bitcrushChosen ? null : lofiNeed;
    }
    const playedByLofi = band.lofiEnabled && lofiNeed === null;
    return bitcrushChosen || playedByLofi ? null : 'Used by Bitcrush';
}

/** Lo-Fi passes the band through until Amount or Codec reaches 0.01, and reduces bits only by its Amount. */
function getLofiNeed(key: CrushKnobKey, band: BacteriaBand): string | null {
    if (key === 'bitDepth') {
        return band.lofiAmount === 0 ? 'Needs some Amount' : null;
    }
    return band.lofiAmount < 0.01 && band.codecArtifact < 0.01 ? 'Needs some Amount or Codec' : null;
}
