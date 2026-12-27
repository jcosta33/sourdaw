import { RENDER_QUANTUM_FRAMES } from '../../offlineScheduler/quantiseSuspendFrame';
import { type OfflineDeviceNode } from '../types';

/**
 * How long Steep Mono Bass crossfades between its two side filters. 10 ms reads as instant on a switch,
 * and its linear fade spreads the paths' difference no further than about 100 Hz around the bass it
 * carries, where a 5 ms fade would spread it twice as wide, towards the more audible midrange.
 */
const MONO_BASS_SWITCH_CROSSFADE_SECONDS = 0.01;

/**
 * A widener's switch: the position it last selected, and the steep path's gain fade that selection
 * started (the legacy gain is always one minus it). A settled path is a fade whose levels are equal.
 */
type MonoBassSwitch = { steep: boolean; fadeStart: number; fromLevel: number; toLevel: number };

/**
 * Each widener's switch, keyed by its steep-path gain. A widener's first write of the switch is its
 * stored value, handed over as it is built, and selects the graph at once; only a later change is a
 * toggle, which crossfades (ADR 0069).
 */
const monoBassSwitches = new WeakMap<GainNode, MonoBassSwitch>();

function selectMonoBassPath(steepGain: GainNode, legacyGain: GainNode, steep: boolean): MonoBassSwitch {
    const level = steep ? 1 : 0;
    steepGain.gain.value = level;
    legacyGain.gain.value = 1 - level;
    return { steep, fadeStart: 0, fromLevel: level, toLevel: level };
}

/** The steep path's gain at `time` on the switch's last fade. */
function steepLevelAt(state: MonoBassSwitch, time: number): number {
    const progress = (time - state.fadeStart) / MONO_BASS_SWITCH_CROSSFADE_SECONDS;
    if (progress >= 1) {
        return state.toLevel;
    }
    if (progress <= 0) {
        return state.fromLevel;
    }
    return state.fromLevel + (state.toLevel - state.fromLevel) * progress;
}

/**
 * Fade a gain from `level` at `start` to `target`. Ending the cut fade on its own line at `start`,
 * rather than holding a fresh value there, keeps a fade that is still running continuous until the
 * new one turns it around.
 */
function fadeGain(gain: AudioParam, level: number, target: number, start: number): void {
    gain.cancelScheduledValues(start);
    gain.linearRampToValueAtTime(level, start);
    gain.linearRampToValueAtTime(target, start + MONO_BASS_SWITCH_CROSSFADE_SECONDS);
}

function readContextBaseLatency(context: BaseAudioContext & { readonly baseLatency?: unknown }): number {
    const { baseLatency } = context;
    return typeof baseLatency === 'number' && Number.isFinite(baseLatency) && baseLatency > 0 ? baseLatency : 0;
}

function monoBassFadeLeadSeconds(context: BaseAudioContext): number {
    return Math.max(RENDER_QUANTUM_FRAMES / context.sampleRate, readContextBaseLatency(context));
}

/**
 * Steep Mono Bass (ADR 0067), toggled by crossfade (ADR 0069). On sounds the 4th-order Linkwitz-Riley
 * path, off the legacy single high-pass. Both filters always run on the side signal, so a toggle is an
 * equal-gain linear crossfade of their two output gains. The paths differ in magnitude and phase near
 * the crossover, so the fade does not hold the level exactly: at its midpoint a side tone just below
 * the crossover dips up to about 2.7 dB below the mean of the two positions' levels, for 10 ms.
 */
function applyMonoBassSteepSwitch(steepGain: GainNode, legacyGain: GainNode, steep: boolean): void {
    const state = monoBassSwitches.get(steepGain);
    if (!state) {
        monoBassSwitches.set(steepGain, selectMonoBassPath(steepGain, legacyGain, steep));
        return;
    }
    if (state.steep === steep) {
        return;
    }
    const { context } = steepGain;
    // The main thread's currentTime trails the render thread by up to baseLatency on a live AudioContext
    // (outputLatency is downstream of the render clock and excluded). OfflineAudioContext has no
    // baseLatency, so max(one render quantum, baseLatency) keeps offline renders one quantum ahead
    // while starting live toggles at their first frame. Clamp against state.fadeStart so a shrinking
    // baseLatency cannot step backward into an earlier uncancelled fade.
    const start = Math.max(context.currentTime + monoBassFadeLeadSeconds(context), state.fadeStart);
    const level = steepLevelAt(state, start);
    const target = steep ? 1 : 0;
    fadeGain(steepGain.gain, level, target, start);
    fadeGain(legacyGain.gain, 1 - level, 1 - target, start);
    state.steep = steep;
    state.fadeStart = start;
    state.fromLevel = level;
    state.toLevel = target;
}

/** The mono-bass crossover frequency on each of the three side filters. */
function applyMonoBassFrequency(dn: OfflineDeviceNode, frequency: number): void {
    const nn = dn.namedNodes;
    const filters = [
        nn?.monoBassFilter ?? dn.nodes[9],
        nn?.monoBassFilterSecondStage ?? dn.nodes[12],
        nn?.monoBassLegacyFilter ?? dn.nodes[13],
    ] as BiquadFilterNode[];
    for (const filter of filters) {
        filter.frequency.value = frequency;
    }
}

/** The Steep Mono Bass switch, written to the two path gains it crossfades. */
function applyMonoBassSwitch(dn: OfflineDeviceNode, steep: number): void {
    const nn = dn.namedNodes;
    const steepGain = (nn?.monoBassSteepGain ?? dn.nodes[14]) as GainNode;
    const legacyGain = (nn?.monoBassLegacyGain ?? dn.nodes[15]) as GainNode;
    applyMonoBassSteepSwitch(steepGain, legacyGain, steep !== 0);
}

/** The mono-bass crossover: its frequency on every filter, and the steep switch when the write carries it. */
function applyMonoBassParams(dn: OfflineDeviceNode, params: Record<string, number>): void {
    const frequency = params['width-mono-bass'];
    if (frequency !== undefined) {
        applyMonoBassFrequency(dn, frequency);
    }
    const steep = params['width-mono-bass-steep'];
    if (steep !== undefined) {
        applyMonoBassSwitch(dn, steep);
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
