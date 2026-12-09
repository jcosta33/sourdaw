import { type OfflineDeviceNode } from '../types';

/**
 * How long Steep Mono Bass crossfades between its two side filters. 10 ms reads as instant on a switch,
 * and its linear fade spreads the paths' difference no further than about 100 Hz around the bass it
 * carries, where a 5 ms fade would spread it twice as wide, towards the more audible midrange.
 */
const MONO_BASS_SWITCH_CROSSFADE_SECONDS = 0.01;

/**
 * The switch position each widener last selected, keyed by its steep-path gain. A widener's first write
 * of the switch is its stored value, handed over as it is built (ADR 0067), and selects the graph at
 * once; only a later change is a toggle, which crossfades.
 */
const selectedSteepSwitch = new WeakMap<GainNode, boolean>();

function selectMonoBassPath(steepGain: GainNode, legacyGain: GainNode, steep: boolean): void {
    steepGain.gain.value = steep ? 1 : 0;
    legacyGain.gain.value = steep ? 0 : 1;
}

/** Ramp from wherever the gain is now, so a toggle during a running fade turns back without a step. */
function rampGain(gain: AudioParam, target: number, now: number): void {
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(target, now + MONO_BASS_SWITCH_CROSSFADE_SECONDS);
}

/**
 * Steep Mono Bass (ADR 0067). On sounds the 4th-order Linkwitz-Riley path, off the legacy single
 * high-pass. Both filters always run on the side signal, so a toggle is an equal-gain linear crossfade
 * of their two output gains: the paths carry one signal, so their sum holds its level through the fade.
 */
function applyMonoBassSteepSwitch(steepGain: GainNode, legacyGain: GainNode, steep: boolean): void {
    const selected = selectedSteepSwitch.get(steepGain);
    selectedSteepSwitch.set(steepGain, steep);
    if (selected === undefined) {
        selectMonoBassPath(steepGain, legacyGain, steep);
        return;
    }
    if (selected === steep) {
        return;
    }
    const now = steepGain.context.currentTime;
    rampGain(steepGain.gain, steep ? 1 : 0, now);
    rampGain(legacyGain.gain, steep ? 0 : 1, now);
}

/** The mono-bass crossover: its frequency on every filter, and the steep switch when the write carries it. */
function applyMonoBassParams(dn: OfflineDeviceNode, params: Record<string, number>): void {
    const nn = dn.namedNodes;
    const frequency = params['width-mono-bass'];
    if (frequency !== undefined) {
        const filters = [
            nn?.monoBassFilter ?? dn.nodes[9],
            nn?.monoBassFilterSecondStage ?? dn.nodes[12],
            nn?.monoBassLegacyFilter ?? dn.nodes[13],
        ] as BiquadFilterNode[];
        for (const filter of filters) {
            filter.frequency.value = frequency;
        }
    }
    const steep = params['width-mono-bass-steep'];
    if (steep !== undefined) {
        const steepGain = (nn?.monoBassSteepGain ?? dn.nodes[14]) as GainNode;
        const legacyGain = (nn?.monoBassLegacyGain ?? dn.nodes[15]) as GainNode;
        applyMonoBassSteepSwitch(steepGain, legacyGain, steep !== 0);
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
