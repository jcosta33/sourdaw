/**
 * The Fermenter's effects in the order the engine runs them (`MasterSynth::process_block` in
 * `crates/daw-dsp/src/fermenter/synth.rs`, after each voice's own drive), and whether each one is at work.
 */
import { type FermenterPatch } from './FermenterPatch';

export const FERMENTER_EFFECTS = [
    'voice',
    'distortion',
    'compressor',
    'reverb',
    'delay',
    'chorus',
    'phaser',
    'eq',
    'output',
] as const;

export type FermenterEffect = (typeof FERMENTER_EFFECTS)[number];

export const FERMENTER_EFFECT_NAMES: Readonly<Record<FermenterEffect, string>> = {
    voice: 'Voice',
    distortion: 'Distortion',
    compressor: 'Compressor',
    reverb: 'Reverb',
    delay: 'Delay',
    chorus: 'Chorus',
    phaser: 'Phaser',
    eq: 'EQ',
    output: 'Output',
};

/** Indexed by `reverbType`. */
export const FERMENTER_REVERB_TYPE_NAMES = ['Plate', 'FDN'] as const;

export type FermenterEffectValues = Pick<
    FermenterPatch,
    | 'voiceDrive'
    | 'distDrive'
    | 'distTone'
    | 'distMix'
    | 'compThreshold'
    | 'compRatio'
    | 'compAttack'
    | 'compRelease'
    | 'compMix'
    | 'reverbType'
    | 'reverbDecay'
    | 'reverbMix'
    | 'delayTime'
    | 'delayFeedback'
    | 'delayMix'
    | 'chorusRate'
    | 'chorusDepth'
    | 'chorusMix'
    | 'phaserRate'
    | 'phaserDepth'
    | 'phaserMix'
    | 'eqLowFreq'
    | 'eqLowGain'
    | 'eqLowQ'
    | 'eqMidFreq'
    | 'eqMidGain'
    | 'eqMidQ'
    | 'eqHighFreq'
    | 'eqHighGain'
    | 'eqHighQ'
    | 'stereoWidth'
    | 'masterGain'
>;

/** The engine skips a mix, and the voice drive, at or below this. */
const ENGINE_AMOUNT_THRESHOLD = 0.001;
/** The engine skips an EQ band whose gain is at or below this many dB either way. */
const ENGINE_EQ_GAIN_THRESHOLD_DB = 0.1;

const MIX_KEYS = {
    distortion: 'distMix',
    compressor: 'compMix',
    reverb: 'reverbMix',
    delay: 'delayMix',
    chorus: 'chorusMix',
    phaser: 'phaserMix',
} as const;

export type FermenterEffectState = {
    /** "Off", a mix or master level in percent, or "On". */
    label: string;
    on: boolean;
};

const OFF: FermenterEffectState = { label: 'Off', on: false };
const ON: FermenterEffectState = { label: 'On', on: true };

function percent(value: number): string {
    return `${Math.round(value * 100)}%`;
}

export function fermenterEqBandAtWork(gainDb: number): boolean {
    return Math.abs(gainDb) > ENGINE_EQ_GAIN_THRESHOLD_DB;
}

function mixEffectState(mix: number): FermenterEffectState {
    return mix > ENGINE_AMOUNT_THRESHOLD ? { label: percent(mix), on: true } : OFF;
}

export function fermenterEffectState(effect: FermenterEffect, values: FermenterEffectValues): FermenterEffectState {
    switch (effect) {
        case 'voice':
            return values.voiceDrive > ENGINE_AMOUNT_THRESHOLD ? ON : OFF;
        case 'eq': {
            const gains = [values.eqLowGain, values.eqMidGain, values.eqHighGain];
            return gains.some(fermenterEqBandAtWork) ? ON : OFF;
        }
        case 'output':
            return { label: percent(values.masterGain), on: true };
        case 'distortion':
        case 'compressor':
        case 'reverb':
        case 'delay':
        case 'chorus':
        case 'phaser':
            return mixEffectState(values[MIX_KEYS[effect]]);
    }
    return OFF;
}
