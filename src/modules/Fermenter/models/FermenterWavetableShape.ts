import { REFERENCE_PHASE_STEP, REFERENCE_PHASES } from './FermenterWaveReference';

const TABLE_SIZE = 2048;
const TAU = Math.fround(2 * Math.PI);

/** The engine picks a table with fewer harmonics for every octave the step per sample climbs. */
const MIP_LEVEL = Math.max(0, Math.floor(Math.log2(REFERENCE_PHASE_STEP * TABLE_SIZE)));
const HIGHEST_HARMONIC = (TABLE_SIZE / 2) >> MIP_LEVEL;

/** Amplitude of harmonic `h` for each waveform, in the engine's order: sine, saw, square, triangle. */
type HarmonicRecipe = (harmonic: number) => number;

const HARMONIC_RECIPES: readonly [HarmonicRecipe, HarmonicRecipe, HarmonicRecipe, HarmonicRecipe] = [
    (harmonic) => (harmonic === 1 ? 1 : 0),
    (harmonic) => (harmonic % 2 === 0 ? -1 : 1) / harmonic,
    (harmonic) => (harmonic % 2 === 1 ? 1 / harmonic : 0),
    (harmonic) => {
        if (harmonic % 2 === 0) {
            return 0;
        }
        const sign = Math.floor(harmonic / 2) % 2 === 0 ? 1 : -1;
        return sign / (harmonic * harmonic);
    },
];

const tablesByWaveform = new Map<number, Float32Array>();

/**
 * Summed in single precision, angle included, as `Wavetable::from_harmonics` does it. The angle of a high
 * harmonic is large enough there to be off by 1e-4 rad, which a fold in the warp magnifies.
 */
function buildTable(recipe: (harmonic: number) => number): Float32Array {
    const sum = new Float32Array(TABLE_SIZE);

    for (let harmonic = 1; harmonic <= HIGHEST_HARMONIC; harmonic += 1) {
        const amplitude = Math.fround(recipe(harmonic));
        if (amplitude === 0) {
            continue;
        }
        for (let index = 0; index < TABLE_SIZE; index += 1) {
            const angle = Math.fround(Math.fround(TAU * (index / TABLE_SIZE)) * harmonic);
            sum[index] = (sum[index] ?? 0) + Math.fround(amplitude * Math.fround(Math.sin(angle)));
        }
    }

    const peak = sum.reduce((highest, value) => Math.max(highest, Math.abs(value)), 0);
    return sum.map((value) => value / peak);
}

function tableFor(waveform: number): Float32Array {
    const built = tablesByWaveform.get(waveform);
    if (built) {
        return built;
    }
    const table = buildTable(HARMONIC_RECIPES[waveform] ?? HARMONIC_RECIPES[0]);
    tablesByWaveform.set(waveform, table);
    return table;
}

/** Two periods read from the band-limited table of `waveform` with linear interpolation. */
export function wavetableShape(waveform: number): Float32Array {
    const table = tableFor(waveform);

    return Float32Array.from(REFERENCE_PHASES, (phase) => {
        const position = phase * TABLE_SIZE;
        const index = Math.floor(position);
        const low = table[index % TABLE_SIZE] ?? 0;
        const high = table[(index + 1) % TABLE_SIZE] ?? 0;
        return low + (position - index) * (high - low);
    });
}
