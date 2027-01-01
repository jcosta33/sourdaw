/**
 * The shape of one envelope as the engine plays it (`crates/daw-dsp/src/fermenter/envelope.rs`): every stage
 * moves towards its goal by one-pole steps with the stage's time as time constant. A stage is described by the
 * share of its drawn length, which runs until a thousandth of its way is left: `time * ln(1000)`.
 */

export type EnvelopeStage = 'attack' | 'decay' | 'sustain' | 'release';
/** Times in seconds, sustain a level from 0 to 1. */
export type EnvelopeSettings = Record<EnvelopeStage, number>;

/** The three stages that take a time, and the range each is set in. */
export const ENVELOPE_TIME_RANGES = {
    attack: { min: 0.001, max: 5 },
    decay: { min: 0.001, max: 5 },
    release: { min: 0.001, max: 10 },
} as const;

/** The part of a stage's way that is left where it is drawn to have ended. */
const ENVELOPE_REMAINDER = 0.001;

/** How far along its way a stage is: 0 at its start, 0.999 at its drawn end. */
function stageProgress(share: number): number {
    return 1 - ENVELOPE_REMAINDER ** share;
}

export function attackLevel(share: number): number {
    return stageProgress(share);
}

export function decayLevel(share: number, sustain: number): number {
    return 1 - (1 - sustain) * stageProgress(share);
}

export function releaseLevel(share: number, sustain: number): number {
    return sustain * (1 - stageProgress(share));
}
