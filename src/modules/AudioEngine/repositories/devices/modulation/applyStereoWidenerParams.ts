import { type OfflineDeviceNode } from '../types';

import { BUTTERWORTH_Q_DB } from './createStereoWidener';

/** Web Audio's default filter Q, in the decibels a highpass reads it in: the legacy single stage's resonance. */
const LEGACY_MONO_BASS_Q_DB = 1;

/**
 * Steep Mono Bass (ADR 0067). On is the 4th-order Linkwitz-Riley high-pass: both stages Butterworth.
 * Off is the legacy graph: stage one at the default Q and stage two an exact identity, since a peaking
 * filter at 0 dB gain has H = 1 by the Audio EQ Cookbook formula.
 */
function applyMonoBassSteepSwitch(first: BiquadFilterNode, second: BiquadFilterNode, steep: boolean): void {
    first.type = 'highpass';
    first.Q.value = steep ? BUTTERWORTH_Q_DB : LEGACY_MONO_BASS_Q_DB;
    second.type = steep ? 'highpass' : 'peaking';
    // A peaking filter reads Q linearly, so the legacy identity stage takes a plain 1, never a dB figure.
    second.Q.value = steep ? BUTTERWORTH_Q_DB : 1;
    second.gain.value = 0;
}

/** The mono-bass crossover: its frequency on both stages, and the steep switch when the write carries it. */
function applyMonoBassParams(dn: OfflineDeviceNode, params: Record<string, number>): void {
    const nn = dn.namedNodes;
    const first = (nn?.monoBassFilter ?? dn.nodes[9]) as BiquadFilterNode;
    const second = (nn?.monoBassFilterSecondStage ?? dn.nodes[12]) as BiquadFilterNode;
    const frequency = params['width-mono-bass'];
    if (frequency !== undefined) {
        first.frequency.value = frequency;
        second.frequency.value = frequency;
    }
    const steep = params['width-mono-bass-steep'];
    if (steep !== undefined) {
        applyMonoBassSteepSwitch(first, second, steep !== 0);
    }
}

export function applyStereoWidenerParams(dn: OfflineDeviceNode, params: Record<string, number>): void {
    const nn = dn.namedNodes;
    const midGain = (nn?.midGain ?? dn.nodes[7]) as GainNode;
    const sideGain = (nn?.sideGain ?? dn.nodes[8]) as GainNode;
    const sideLevel = (nn?.sideLevel ?? dn.nodes[11]) as GainNode;

    if (params['width-amount'] !== undefined) {
        sideGain.gain.value = params['width-amount'];
    }
    if (params['width-mid'] !== undefined) {
        // We'll apply it to the midGain node instead
        midGain.gain.value = 10 ** (params['width-mid'] / 20);
    }
    // Side Level, declared in dB (-12..+6): trims or boosts the side path
    // after width, before the decode matrix. 0 dB leaves it untouched.
    if (params['width-side'] !== undefined) {
        sideLevel.gain.value = 10 ** (params['width-side'] / 20);
    }
    applyMonoBassParams(dn, params);
}
