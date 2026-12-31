import { type ParamEngine } from './ParamEngine';

/** How far below its own total energy a band's tail is timed, in dB. */
export const DECAY_LEVELS_DB = [10, 20, 30, 40, 50, 60] as const;

export type DecayLevelDb = (typeof DECAY_LEVELS_DB)[number];

/** The nominal third-octave centres from 20 Hz to 20 kHz. */
export const DECAY_BAND_FREQUENCIES_HZ = [
    20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000,
] as const;

export type DecayBand = {
    frequencyHz: number;
    /**
     * Seconds from the wet response's first arrival until the band is that many
     * dB down, always finite. A time longer than the rendered window, which is
     * at most 60 s, is extrapolated from the tail's final slope, so a drawing
     * can limit its axis there. `null` when the tail is not falling where the
     * window ends: the band has no decay time.
     */
    secondsToDrop: Readonly<Record<DecayLevelDb, number>> | null;
};

/** A reverse or frozen reverb has no decay time, so it carries no bands. */
export type DutchOvenDecay =
    { state: 'decays'; bands: readonly DecayBand[] } | { state: 'no-decay-time'; cause: 'reverse' | 'freeze' };

/** The Proof Chamber engine as a measurement drives it. */
export type DecayEngine = ParamEngine & {
    process(frames: number): number;
    get_left_ptr(): number;
    get_right_ptr(): number;
    get_param_names(): string;
    free(): void;
};

/** One wasm realm's engine constructor and the memory its pointers address. */
export type DecayEngineHost = {
    memory: WebAssembly.Memory;
    createEngine(sampleRate: number): DecayEngine;
};

export type DutchOvenDecayRequest = {
    parameterValues: Readonly<Record<string, number>>;
    sampleRate: number;
};

export type DutchOvenDecayWorkerRequest = DutchOvenDecayRequest & { wasmModule: WebAssembly.Module };

export type DutchOvenDecayWorkerReply =
    { type: 'measured'; decay: DutchOvenDecay } | { type: 'failed'; message: string };
