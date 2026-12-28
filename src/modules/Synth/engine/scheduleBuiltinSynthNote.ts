/**
 * Synth-private engine owner for realtime built-in synthesizer note scheduling.
 */

import { MAX_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { clampMidiData7, MAX_MIDI_DATA_7BIT, PITCH_BEND_CENTER } from '#/utils/midiData';
import { midiNoteToFrequency, SEMITONES_PER_OCTAVE } from '#/utils/pitch';

import {
    type BuiltinSynthAdvance,
    type BuiltinSynthMpeParams,
    type BuiltinSynthParams,
    type BuiltinSynthVoiceAutomation,
} from '../models/BuiltinSynthTypes';
import { type OfflineSumConnector } from '../models/OfflineSumConnector';

import { createBuiltinSynthVoiceFollower } from './builtinSynthVoiceFollower';
import {
    DEFAULT_VIBRATO_DELAY_SECONDS,
    NOISE_BURST_SECONDS,
    VIBRATO_FADE_IN_SECONDS,
} from './createBuiltinSynthVoiceStages';
import { fillSeededNoise, NOISE_STREAM_SEEDS } from './fillSeededNoise';
import { type BuiltinSynthVoiceTarget, isBuiltinSynthTargetFollowed } from './isBuiltinSynthTargetFollowed';
import { resolveBuiltinSynthFilterCutoff } from './resolveBuiltinSynthFilterCutoff';

/** The longest release the descriptor declares; a followed voice's sources stop no sooner until release is latched. */
const MAX_RELEASE_SECONDS = 5;
const SOURCE_STOP_PADDING_SECONDS = 0.01;

// Pre-generated noise buffer (§54.1 — avoid per-note AudioBuffer allocation).
// Cached by AudioContext sample rate — reused across every note until the
// context sample rate changes. Not observable externally, so a plain
// module-level `let` is the idiomatic shape per docs/03-state-management.md.
let cachedNoiseBuffer: AudioBuffer | null = null;
function getNoiseBuffer(ctx: BaseAudioContext): AudioBuffer {
    if (cachedNoiseBuffer && cachedNoiseBuffer.sampleRate === ctx.sampleRate) {
        return cachedNoiseBuffer;
    }
    const len = Math.ceil(ctx.sampleRate * 0.1); // 100ms of noise
    const buf = new AudioBuffer({ numberOfChannels: 1, length: len, sampleRate: ctx.sampleRate });
    fillSeededNoise(buf.getChannelData(0), NOISE_STREAM_SEEDS.synth);
    cachedNoiseBuffer = buf;
    return buf;
}

type ScheduleBuiltinSynthNoteInput = {
    ctx: BaseAudioContext;
    destination: AudioNode;
    pitch: number;
    startTime: number;
    duration: number;
    velocity: number;
    params: BuiltinSynthParams;
    mpe?: BuiltinSynthMpeParams;
    clipGain: number;
    /** Offline-only deterministic sum; live callers leave it unset and connect directly. */
    connectSum?: OfflineSumConnector;
    /** Set when automation drives the synth; `advance` then writes the followed AudioParams. */
    automation?: BuiltinSynthVoiceAutomation;
    monitoredPitchBend?: { initialCents: number };
};

type BuiltinSynthSource = OscillatorNode & { _env: GainNode };

type AutomatedBuiltinSynthNote = {
    source: BuiltinSynthSource;
    advance: BuiltinSynthAdvance;
    retireAutomation: (audioTime: number) => boolean;
};

type MonitoredBuiltinSynthNote = AutomatedBuiltinSynthNote & {
    setPitchBend: (cents: number, audioTime: number) => void;
};

// Skip `onended` teardown on OfflineAudioContext: asynchronous main-thread
// callbacks fire at a varying render quantum while the offline render thread
// advances, mutating the live graph mid-render. Offline contexts and all their
// nodes are discarded after `startRendering()`.
function disconnectOnEnded(
    ctx: BaseAudioContext,
    source: AudioScheduledSourceNode,
    nodes: AudioNode[],
    onEnded?: () => void
): void {
    if (typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext) {
        return;
    }
    source.onended = () => {
        onEnded?.();
        for (const node of nodes) {
            try {
                node.disconnect();
            } catch {
                /* already disconnected */
            }
        }
    };
}

export function scheduleBuiltinSynthNote(
    input: ScheduleBuiltinSynthNoteInput & {
        automation: BuiltinSynthVoiceAutomation;
        monitoredPitchBend: { initialCents: number };
    }
): MonitoredBuiltinSynthNote;
export function scheduleBuiltinSynthNote(
    input: ScheduleBuiltinSynthNoteInput & { automation: BuiltinSynthVoiceAutomation }
): AutomatedBuiltinSynthNote;
export function scheduleBuiltinSynthNote(
    input: ScheduleBuiltinSynthNoteInput & { automation?: undefined }
): BuiltinSynthSource;
export function scheduleBuiltinSynthNote({
    ctx,
    destination,
    pitch,
    startTime,
    duration,
    velocity,
    params,
    mpe,
    clipGain,
    connectSum,
    automation,
    monitoredPitchBend,
}: ScheduleBuiltinSynthNoteInput): BuiltinSynthSource | AutomatedBuiltinSynthNote | MonitoredBuiltinSynthNote {
    // Clamp velocity to MIDI range before it drives any timing/gain math. An
    // out-of-range value would make velAttack negative (velocity > 190.5),
    // scheduling envelope/filter events in the past. Mirrors the clamp in
    // scheduleDrumKitNote / scheduleFaustNote.
    const safeVelocity = clampMidiData7(velocity);
    const baseFrequency = midiNoteToFrequency(pitch);
    // Velocity-sensitive attack: harder hits = faster attack (real instrument behavior)
    const velAttack = params.attack * (1.5 - safeVelocity / MAX_MIDI_DATA_7BIT);
    const peakGain = (safeVelocity / MAX_MIDI_DATA_7BIT) * params.gain * clipGain;
    const sustainLevel = peakGain * params.sustain;

    let frequency = baseFrequency;
    // The range comes from the caller, never from a constant here. This file
    // used to hold its own `MPE_BEND_RANGE_SEMITONES = 48`, which is how a bend
    // recorded on a controller set to ±12 played back four times too deep
    // (audit MD-8).
    if (mpe?.pitchBend !== undefined && mpe.pitchBendRangeSemitones !== undefined) {
        const bendSemitones = (mpe.pitchBend / PITCH_BEND_CENTER) * mpe.pitchBendRangeSemitones;
        frequency = baseFrequency * 2 ** (bendSemitones / SEMITONES_PER_OCTAVE);
    }

    const followedParams = automation?.followedParams ?? new Set<string>();
    const targets = new Map<BuiltinSynthVoiceTarget, AudioParam>();
    /** Leaves an AudioParam that depends on a followed parameter to the follower; any other keeps its static writes. */
    const drive = (target: BuiltinSynthVoiceTarget, audioParam: AudioParam, writeStatic: () => void): void => {
        if (isBuiltinSynthTargetFollowed({ target, followedParams, params, slide: mpe?.slide })) {
            targets.set(target, audioParam);
        } else {
            writeStatic();
        }
    };
    // A followed layer is built even at zero, so its topology never changes mid-note.
    const hasOsc2 = followedParams.has('osc2Mix') || params.osc2Mix > 0;
    const hasSpread = hasOsc2 && (followedParams.has('stereoSpread') || params.stereoSpread > 0);

    // Mixer before filter
    const mixer = ctx.createGain();
    const connectToMixer = (source: AudioNode): void => {
        if (connectSum) {
            connectSum(source, mixer);
        } else {
            source.connect(mixer);
        }
    };

    // Track all nodes for cleanup
    const cleanupNodes: AudioNode[] = [mixer];
    let osc2: OscillatorNode | null = null;
    let subOsc: OscillatorNode | null = null;

    // -- Primary oscillator --
    const osc1 = ctx.createOscillator();
    osc1.type = params.waveform;
    osc1.frequency.setValueAtTime(frequency, startTime);
    drive('osc1Detune', osc1.detune, () => {
        osc1.detune.value = params.detune;
    });
    const osc1Gain = ctx.createGain();
    drive('osc1Level', osc1Gain.gain, () => {
        osc1Gain.gain.value = params.osc2Mix > 0 ? 1 - params.osc2Mix : 1;
    });
    osc1.connect(osc1Gain);
    cleanupNodes.push(osc1, osc1Gain);

    // Stereo spread: pan osc1 left and osc2 right for spatial width
    if (hasSpread) {
        const pan1 = new StereoPannerNode(ctx, { pan: -params.stereoSpread });
        drive('panLeft', pan1.pan, () => {});
        osc1Gain.connect(pan1);
        connectToMixer(pan1);
        cleanupNodes.push(pan1);
    } else {
        connectToMixer(osc1Gain);
    }

    // -- Second oscillator (if osc2Mix > 0 or automated) --
    if (hasOsc2) {
        const secondOsc = ctx.createOscillator();
        osc2 = secondOsc;
        secondOsc.type = params.osc2Waveform;
        secondOsc.frequency.setValueAtTime(frequency, startTime);
        drive('osc2Detune', secondOsc.detune, () => {
            secondOsc.detune.value = params.detune + params.osc2Detune;
        });
        const osc2Gain = ctx.createGain();
        drive('osc2Level', osc2Gain.gain, () => {
            osc2Gain.gain.value = params.osc2Mix;
        });
        secondOsc.connect(osc2Gain);

        // Stereo spread: pan osc2 to the right
        if (hasSpread) {
            const pan2 = new StereoPannerNode(ctx, { pan: params.stereoSpread });
            drive('panRight', pan2.pan, () => {});
            osc2Gain.connect(pan2);
            connectToMixer(pan2);
            cleanupNodes.push(pan2);
        } else {
            connectToMixer(osc2Gain);
        }
        cleanupNodes.push(secondOsc, osc2Gain);
    }

    // -- Sub-oscillator (one octave below, if subOscLevel > 0 or automated) --
    if (followedParams.has('subOscLevel') || params.subOscLevel > 0) {
        subOsc = ctx.createOscillator();
        subOsc.type = 'sine';
        subOsc.frequency.setValueAtTime(frequency / 2, startTime);
        const subGain = ctx.createGain();
        drive('subLevel', subGain.gain, () => {
            subGain.gain.value = params.subOscLevel;
        });
        subOsc.connect(subGain);
        connectToMixer(subGain);
        cleanupNodes.push(subOsc, subGain);
    }

    // -- Noise layer (if noiseLevel > 0 or automated) --
    // Uses a fast 50ms decay envelope to simulate pluck/hammer attack transients
    let noiseSource: AudioBufferSourceNode | null = null;
    if (followedParams.has('noiseLevel') || params.noiseLevel > 0) {
        noiseSource = ctx.createBufferSource();
        noiseSource.buffer = getNoiseBuffer(ctx);
        const noiseGain = ctx.createGain();
        // Fast attack-decay envelope for the noise burst
        drive('noiseLevel', noiseGain.gain, () => {
            noiseGain.gain.setValueAtTime(params.noiseLevel * 0.5, startTime);
            noiseGain.gain.exponentialRampToValueAtTime(0.001, startTime + NOISE_BURST_SECONDS);
        });
        noiseSource.connect(noiseGain);
        connectToMixer(noiseGain);
        cleanupNodes.push(noiseGain);
    }

    // -- Filter with velocity sensitivity and pitch tracking --
    const filter = ctx.createBiquadFilter();
    filter.type = params.filterType;

    const filterCutoff = resolveBuiltinSynthFilterCutoff({
        cutoff: params.filterCutoff,
        velocity: safeVelocity,
        velocitySensitivity: params.filterVelocitySensitivity,
        frequency,
        pressure: mpe?.pressure,
    });

    // Filter envelope: starts at cutoff+envAmount, decays to cutoff
    // This creates bright-attack-to-dark-sustain character (piano, bells, plucks)
    drive('filterFrequency', filter.frequency, () => {
        if (params.filterEnvAmount > 0) {
            const filterPeak = Math.min(filterCutoff + params.filterEnvAmount, MAX_AUDIBLE_FREQ_HZ);
            filter.frequency.setValueAtTime(filterPeak, startTime);
            const filterAttackEnd = startTime + params.attack;
            const filterDecayEnd = filterAttackEnd + params.decay;
            // Hold at peak during attack, then sweep down during decay
            filter.frequency.setValueAtTime(filterPeak, filterAttackEnd);
            filter.frequency.exponentialRampToValueAtTime(Math.max(filterCutoff, 20), filterDecayEnd);
        } else {
            filter.frequency.setValueAtTime(filterCutoff, startTime);
        }
    });

    let filterQ = params.filterResonance;
    if (mpe?.slide !== undefined) {
        filterQ = (mpe.slide / MAX_MIDI_DATA_7BIT) * 20;
    }
    drive('filterResonance', filter.Q, () => {
        filter.Q.setValueAtTime(filterQ, startTime);
    });

    // -- Envelope (using velocity-sensitive attack) --
    const env = ctx.createGain();

    const attackEnd = startTime + velAttack;
    const decayEnd = attackEnd + params.decay;
    const releaseStart = startTime + duration;
    const releaseEnd = releaseStart + params.release;

    drive('envelope', env.gain, () => {
        env.gain.setValueAtTime(0, startTime);

        if (releaseStart <= attackEnd) {
            // Note released during attack: ramp only up to the interpolated level reached at note-off
            const attackProgress = velAttack > 0 ? (releaseStart - startTime) / velAttack : 1;
            const currentGain = peakGain * Math.max(0, Math.min(1, attackProgress));
            env.gain.linearRampToValueAtTime(currentGain, releaseStart);
        } else if (releaseStart < decayEnd) {
            // Note released during decay: complete attack, then ramp down to interpolated decay level
            env.gain.linearRampToValueAtTime(peakGain, attackEnd);
            const decayProgress = params.decay > 0 ? (releaseStart - attackEnd) / params.decay : 1;
            const currentGain = peakGain + (sustainLevel - peakGain) * Math.max(0, Math.min(1, decayProgress));
            env.gain.linearRampToValueAtTime(currentGain, releaseStart);
        } else {
            // Note sustained: full attack and decay, hold at sustain until note-off
            env.gain.linearRampToValueAtTime(peakGain, attackEnd);
            env.gain.linearRampToValueAtTime(sustainLevel, decayEnd);
            if (releaseStart > decayEnd) {
                env.gain.setValueAtTime(sustainLevel, releaseStart);
            }
        }

        env.gain.linearRampToValueAtTime(0, releaseEnd);
    });

    // -- Signal chain: mixer -> filter -> env -> destination --
    mixer.connect(filter);
    filter.connect(env);
    env.connect(destination);
    cleanupNodes.push(filter, env);

    // -- Vibrato LFO (pitch modulation after attack phase) --
    let vibratoLfo: OscillatorNode | null = null;
    const hasVibratoRate = followedParams.has('vibratoRate') || params.vibratoRate > 0;
    const hasVibratoDepth = followedParams.has('vibratoDepth') || params.vibratoDepth > 0;
    if (hasVibratoRate && hasVibratoDepth) {
        const lfo = ctx.createOscillator();
        vibratoLfo = lfo;
        lfo.type = 'sine';
        drive('vibratoFrequency', lfo.frequency, () => {
            lfo.frequency.setValueAtTime(params.vibratoRate, startTime);
        });
        const vibratoGain = ctx.createGain();
        // Ramp vibrato in after delay period so it doesn't wobble the onset
        const vibDelay = params.vibratoDelay ?? DEFAULT_VIBRATO_DELAY_SECONDS;
        drive('vibratoDepth', vibratoGain.gain, () => {
            const fadeInStart = attackEnd + vibDelay;
            vibratoGain.gain.setValueAtTime(0, startTime);
            vibratoGain.gain.linearRampToValueAtTime(0, fadeInStart);
            vibratoGain.gain.linearRampToValueAtTime(params.vibratoDepth, fadeInStart + VIBRATO_FADE_IN_SECONDS);
        });
        lfo.connect(vibratoGain);
        // Connect to all oscillators' detune params
        vibratoGain.connect(osc1.detune);
        if (osc2) {
            vibratoGain.connect(osc2.detune);
        }
        if (subOsc) {
            vibratoGain.connect(subOsc.detune);
        }
        cleanupNodes.push(lfo, vibratoGain);
    }

    // -- Start all sources --
    const sources = [osc1, osc2, subOsc, noiseSource, vibratoLfo].filter((source) => source !== null);
    const stopTime = (automation ? releaseStart + MAX_RELEASE_SECONDS : releaseEnd) + SOURCE_STOP_PADDING_SECONDS;
    for (const source of sources) {
        source.start(startTime);
        source.stop(stopTime);
    }

    let follower: ReturnType<typeof createBuiltinSynthVoiceFollower> | null = null;
    if (automation) {
        follower = createBuiltinSynthVoiceFollower({
            targets,
            followedParams,
            params,
            startTime,
            duration,
            velocity: safeVelocity,
            clipGain,
            frequency,
            pressure: mpe?.pressure,
            now: () => ctx.currentTime,
            onReleaseLatched: (latchedReleaseEnd) => {
                for (const source of sources) {
                    source.stop(latchedReleaseEnd + SOURCE_STOP_PADDING_SECONDS);
                }
            },
        });
    }

    // Expose the amplitude-envelope GainNode for live note-off handling.
    const result = osc1 as BuiltinSynthSource;
    result._env = env;
    if (!follower || !monitoredPitchBend) {
        disconnectOnEnded(ctx, osc1, cleanupNodes, () => follower?.end());
        if (!follower) {
            return result;
        }
        return { source: result, advance: follower.advance, retireAutomation: follower.retireAutomation };
    }

    const monitoredFollower = follower;
    let pitchOffset: ConstantSourceNode | null = null;
    let pitchControlRetired = false;
    let sourceEnded = false;
    const createPitchOffset = (cents: number, audioTime: number): ConstantSourceNode => {
        const offset = ctx.createConstantSource();
        offset.offset.setValueAtTime(cents, audioTime);
        offset.connect(osc1.detune);
        offset.start(audioTime);
        pitchOffset = offset;
        return offset;
    };
    if (monitoredPitchBend.initialCents !== 0) {
        createPitchOffset(monitoredPitchBend.initialCents, startTime);
    }
    const setPitchBend = (cents: number, audioTime: number): void => {
        if (pitchControlRetired || (!pitchOffset && cents === 0)) {
            return;
        }
        const offset = pitchOffset ?? createPitchOffset(0, audioTime);
        offset.offset.setTargetAtTime(cents, audioTime, 0.003);
    };
    const retireAutomation = (audioTime: number): boolean => {
        pitchControlRetired = true;
        return monitoredFollower.retireAutomation(audioTime);
    };
    disconnectOnEnded(ctx, osc1, cleanupNodes, () => {
        if (sourceEnded) {
            return;
        }
        sourceEnded = true;
        pitchControlRetired = true;
        monitoredFollower.end();
        if (pitchOffset) {
            pitchOffset.stop();
            pitchOffset.disconnect();
        }
    });
    return { source: result, advance: monitoredFollower.advance, retireAutomation, setPitchBend };
}
