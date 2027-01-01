import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type ProofPatch } from '../../models/ProofPatch';

export const MIN_FREQ = 20;
export const MAX_FREQ = MAX_AUDIBLE_FREQ_HZ;
export const DB_RANGE = 18;
export const BAND_COLORS = ['#6BAACE', '#52BA46', '#E0AA2A', '#FF5F80', '#4CB8B8', '#954EB2', '#6BAACE', '#52BA46'];
export const CHANNEL_INDICATORS: Record<number, string> = { 0: '', 1: 'M', 2: 'S' };

// Keyboard nudge steps for the focusable band handles. Frequency moves
// multiplicatively so each press covers a constant distance on the log axis
// (the axis the curve is drawn on); gain moves in 0.5 dB steps, matching the
// drag quantization below.
export const FREQ_NUDGE_RATIO = 1.05;
export const GAIN_NUDGE_DB = 0.5;

/** Human-readable band-type names for the keyboard slider aria-labels. */
export const BAND_TYPE_LABELS: Record<number, string> = {
    0: 'peak',
    1: 'low shelf',
    2: 'high shelf',
    3: 'high pass',
    4: 'low pass',
};

export const clampFreq = (freq: number): number => Math.round(Math.max(MIN_FREQ, Math.min(MAX_FREQ, freq)));

export const clampGain = (gain: number): number => {
    const rounded = Math.round(Math.max(-DB_RANGE, Math.min(DB_RANGE, gain)) * 2) / 2;
    return rounded === 0 ? 0 : rounded;
};

export const freqToX = (freq: number, w: number): number =>
    (Math.log10(freq / MIN_FREQ) / Math.log10(MAX_FREQ / MIN_FREQ)) * w;

export const xToFreq = (x: number, w: number): number => MIN_FREQ * (MAX_FREQ / MIN_FREQ) ** (x / w);

export const gainToY = (gain: number, h: number): number => h / 2 - (gain / DB_RANGE) * (h / 2);

export const yToGain = (y: number, h: number): number => (-(y - h / 2) / (h / 2)) * DB_RANGE;

/**
 * Pointer position converted from visual pixels (the bounding box's space) to
 * the canvas's layout pixels — the space every band position (`freqToX`,
 * `gainToY`) is computed in. The two spaces diverge whenever the canvas is
 * displayed at a scale (200% UI scale, browser zoom), and using client coords
 * directly doubles every pointer position there, so the hit test never finds a
 * band. A zero-size rect (canvas not yet laid out, jsdom) maps 1:1.
 */
export const pointerToCanvasPoint = (
    canvas: HTMLCanvasElement,
    size: { width: number; height: number },
    point: { x: number; y: number }
): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? size.width / rect.width : 1;
    const scaleY = rect.height > 0 ? size.height / rect.height : 1;
    return { x: (point.x - rect.left) * scaleX, y: (point.y - rect.top) * scaleY };
};

/** EQ band type ids (mirror of the engine's filter kinds). */
export const EQ_PEAK = 0;
export const EQ_LOW_SHELF = 1;
export const EQ_HIGH_SHELF = 2;
export const EQ_HIGH_PASS = 3;
export const EQ_LOW_PASS = 4;

/** Gain is meaningful only for peak/shelf bands; HP/LP cutoff filters ignore it. */
export const bandUsesGain = (type: number): boolean =>
    type === EQ_PEAK || type === EQ_LOW_SHELF || type === EQ_HIGH_SHELF;

/**
 * Reference sample rate for coefficient design. The curve is drawn over
 * 20 Hz – 20 kHz, well below Nyquist at this rate, so the analytic response
 * matches what a `BiquadFilterNode` of the same type/freq/gain/Q produces.
 */
const DESIGN_SR = 48000;

/**
 * Analytic magnitude (dB) of an RBJ biquad of the given type, evaluated at
 * frequency `f`. Covers peak, low/high shelf, and high/low pass so shelves
 * draw as shelves and HP/LP draw their real rolloff — matching the engine
 * filters and `BiquadFilterNode.getFrequencyResponse`. Pure, allocation-light
 * (fixed locals, no arrays), safe to call per curve point.
 */
type EqBandMagInput = { type: number; f: number; fc: number; gainDb: number; Q: number };

export const eqBandMag = ({ type, f, fc, gainDb, Q }: EqBandMagInput): number => {
    // Peak/shelf at unity gain are perfectly flat; short-circuit to avoid float noise.
    if (bandUsesGain(type) && Math.abs(gainDb) < 0.01) {
        return 0;
    }

    const w0 = (2 * Math.PI * fc) / DESIGN_SR;
    const cw0 = Math.cos(w0);
    const sw0 = Math.sin(w0);
    const A = 10 ** (gainDb / 40);
    const alpha = sw0 / (2 * Q);

    let b0: number;
    let b1: number;
    let b2: number;
    let a0: number;
    let a1: number;
    let a2: number;

    switch (type) {
        case EQ_LOW_SHELF: {
            const tsa = 2 * Math.sqrt(A) * alpha;
            b0 = A * (A + 1 - (A - 1) * cw0 + tsa);
            b1 = 2 * A * (A - 1 - (A + 1) * cw0);
            b2 = A * (A + 1 - (A - 1) * cw0 - tsa);
            a0 = A + 1 + (A - 1) * cw0 + tsa;
            a1 = -2 * (A - 1 + (A + 1) * cw0);
            a2 = A + 1 + (A - 1) * cw0 - tsa;
            break;
        }
        case EQ_HIGH_SHELF: {
            const tsa = 2 * Math.sqrt(A) * alpha;
            b0 = A * (A + 1 + (A - 1) * cw0 + tsa);
            b1 = -2 * A * (A - 1 + (A + 1) * cw0);
            b2 = A * (A + 1 + (A - 1) * cw0 - tsa);
            a0 = A + 1 - (A - 1) * cw0 + tsa;
            a1 = 2 * (A - 1 - (A + 1) * cw0);
            a2 = A + 1 - (A - 1) * cw0 - tsa;
            break;
        }
        case EQ_HIGH_PASS:
            b0 = (1 + cw0) / 2;
            b1 = -(1 + cw0);
            b2 = (1 + cw0) / 2;
            a0 = 1 + alpha;
            a1 = -2 * cw0;
            a2 = 1 - alpha;
            break;
        case EQ_LOW_PASS:
            b0 = (1 - cw0) / 2;
            b1 = 1 - cw0;
            b2 = (1 - cw0) / 2;
            a0 = 1 + alpha;
            a1 = -2 * cw0;
            a2 = 1 - alpha;
            break;
        case EQ_PEAK:
        default:
            b0 = 1 + alpha * A;
            b1 = -2 * cw0;
            b2 = 1 - alpha * A;
            a0 = 1 + alpha / A;
            a1 = -2 * cw0;
            a2 = 1 - alpha / A;
            break;
    }

    // |H(e^{jw})| evaluated from the (normalised) coefficients.
    const w = (2 * Math.PI * f) / DESIGN_SR;
    const cw = Math.cos(w);
    const sw = Math.sin(w);
    const c2w = Math.cos(2 * w);
    const s2w = Math.sin(2 * w);

    const numRe = (b0 + b1 * cw + b2 * c2w) / a0;
    const numIm = -(b1 * sw + b2 * s2w) / a0;
    const denRe = (a0 + a1 * cw + a2 * c2w) / a0;
    const denIm = -(a1 * sw + a2 * s2w) / a0;

    const numMag = Math.hypot(numRe, numIm);
    const denMag = Math.hypot(denRe, denIm);
    if (denMag === 0) {
        return 0;
    }
    return 20 * Math.log10(numMag / denMag);
};

type EqBand = ProofPatch['eqBands'][number];

/** dB height of a band's handle: peak/shelf sit at their gain, HP/LP on their own cutoff response. */
export const bandDotDb = (band: EqBand): number => {
    if (bandUsesGain(band.type)) {
        return band.gain;
    }
    return eqBandMag({ type: band.type, f: band.freq, fc: band.freq, gainDb: band.gain, Q: band.q });
};

export const clampBandFrequency = (freq: number): number =>
    Math.round(Math.max(MIN_AUDIBLE_FREQ_HZ, Math.min(MAX_AUDIBLE_FREQ_HZ, freq)));
