import { formatMidiNoteName } from '#/utils/noteNames';

import { type TemperamentIndex } from '../../models/GrandBouleDeviceState';

export const PIANO_KEY_COUNT = 88;
export const PIANO_LOWEST_MIDI = 21;
export const PIANO_HIGHEST_MIDI = 108;
export const REFERENCE_SAMPLE_RATE = 48_000;

export const STRINGS_SVG_WIDTH = 640;
export const STRINGS_SVG_HEIGHT = 584;
export const STRINGS_TOP = 36;
export const STRINGS_ROW_HEIGHT = 6;
export const STRINGS_PX_PER_SEC = 30;
export const STRINGS_X0 = 92;
export const STRINGS_BOTTOM = STRINGS_TOP + PIANO_KEY_COUNT * STRINGS_ROW_HEIGHT;

const BLACK_PITCH_CLASSES = new Set([1, 3, 6, 8, 10]);

const PIANO_NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'] as const;

const TEMPERAMENT_TABLES: Record<TemperamentIndex, readonly number[]> = {
    0: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    1: [11.7, 2.0, 3.9, 5.9, 2.0, 9.8, 0.0, 7.8, 3.9, 0.0, 7.8, 3.9],
    2: [10.3, 0.5, 3.4, 4.4, -3.4, 8.3, 0.5, 6.8, 2.4, 0.0, 6.4, -1.5],
    3: [5.9, 0.0, 2.0, 3.9, -2.0, 7.8, -2.0, 3.9, 2.0, 0.0, 5.9, -3.9],
    4: [5.9, -3.9, 2.0, 0.0, -2.0, 3.9, -5.9, 3.9, -2.0, 0.0, 2.0, -3.9],
    5: [10.3, -13.7, 3.4, 20.5, -3.4, 13.7, -10.3, 6.8, -17.1, 0.0, 17.1, -6.8],
};

export function midiToPianoKey(midiNote: number): number | null {
    if (!Number.isInteger(midiNote) || midiNote < PIANO_LOWEST_MIDI || midiNote > PIANO_HIGHEST_MIDI) {
        return null;
    }
    return midiNote - PIANO_LOWEST_MIDI + 1;
}

export function pianoKeyToMidi(key: number): number {
    return key + PIANO_LOWEST_MIDI - 1;
}

export function pianoKeyRowY(key: number): number {
    return STRINGS_TOP + (key - 1) * STRINGS_ROW_HEIGHT;
}

export function isBlackPianoKey(key: number): boolean {
    return BLACK_PITCH_CLASSES.has(pianoKeyToMidi(key) % 12);
}

export function pianoKeyNoteName(key: number): string {
    const midi = pianoKeyToMidi(key);
    const name = PIANO_NOTE_NAMES[midi % 12] ?? 'C';
    const octave = Math.floor(midi / 12) - 1;
    return `${name}${octave}`;
}

export function describeActiveNotes(activeNotes: ReadonlyMap<number, number>): string {
    if (activeNotes.size === 0) {
        return 'No notes playing';
    }
    const sorted = Array.from(activeNotes.keys()).sort((a, b) => a - b);
    const names = sorted.map((midi) => formatMidiNoteName(midi) ?? `MIDI ${midi}`);
    return `Playing ${names.join(', ')}`;
}

export function temperamentOffsetCents(temperament: TemperamentIndex, key: number): number {
    const pitchClass = ((pianoKeyToMidi(key) % 12) + 12) % 12;
    return TEMPERAMENT_TABLES[temperament][pitchClass] ?? 0;
}

export function railsbackSmoothCents(key: number): number {
    const clamped = Math.max(1, Math.min(PIANO_KEY_COUNT, key));
    if (clamped === 49) {
        return 0;
    }
    if (clamped < 49) {
        const t = (49 - clamped) / 48;
        return -(14 * t ** 1.35 + 3 * t * t * t);
    }
    const t = (clamped - 49) / 39;
    return 32 * t ** 1.5 + 7 * t * t * t;
}

function rawJitterAt(index: number): number {
    let value = (index + 0x6d2b79f5) >>> 0;
    value = (value ^ (value >>> 15)) >>> 0;
    value = Math.imul(value, 0x2c1b3c6d) >>> 0;
    value = (value ^ (value >>> 12)) >>> 0;
    value = Math.imul(value, 0x297a2d39) >>> 0;
    value = (value ^ (value >>> 15)) >>> 0;
    return (value / 4294967295) * 2 - 1;
}

function blendedJitterAt(index: number): number {
    const previous = rawJitterAt(Math.max(0, index - 1));
    const current = rawJitterAt(index);
    const next = rawJitterAt(Math.min(PIANO_KEY_COUNT - 1, index + 1));
    return previous * 0.22 + current * 0.56 + next * 0.22;
}

export function railsbackJitterCents(key: number): number {
    const index = Math.max(0, Math.min(PIANO_KEY_COUNT - 1, Math.trunc(key) - 1));
    const anchored = blendedJitterAt(index) - blendedJitterAt(48);
    const registerScale = 1.45 - 0.35 * (index / (PIANO_KEY_COUNT - 1));
    return anchored * registerScale;
}

export type KeyTuningInput = {
    key: number;
    stretchAmount: number;
    temperament: TemperamentIndex;
};

export function keyTuningOffsetCents(input: KeyTuningInput): number {
    return (
        railsbackJitterCents(input.key) +
        input.stretchAmount * railsbackSmoothCents(input.key) +
        temperamentOffsetCents(input.temperament, input.key)
    );
}

export function keyFundamentalHz(input: KeyTuningInput): number {
    return 440 * 2 ** ((input.key - 49) / 12 + keyTuningOffsetCents(input) / 1200);
}

export function unisonStringCount(key: number): 1 | 2 | 3 {
    if (key <= 8) {
        return 1;
    }
    if (key <= 16) {
        return 2;
    }
    return 3;
}

export function keyHasDamper(key: number): boolean {
    return key <= 76;
}

export function hammerStrikeRatio(key: number): number {
    if (key <= 40) {
        const t = (key - 1) / 39;
        return 1 / 7 + t * (1 / 8 - 1 / 7);
    }
    const t = (key - 40) / 48;
    return 1 / 8 + t * (1 / 12 - 1 / 8);
}

export function damperLiftFraction(sustain: number, sustainThreshold: number): number {
    const low = Math.max(0, Math.min(0.5, sustainThreshold));
    const high = 0.85;
    const t = Math.max(0, Math.min(1, (sustain - low) / (high - low)));
    return t * t * (3 - 2 * t);
}

export type KeyRingTimeInput = {
    key: number;
    isHeld: boolean;
    stretchAmount: number;
    temperament: TemperamentIndex;
    sustain: number;
    sustainThreshold: number;
    sampleRate?: number;
    damperFirmness?: number;
};

export function keyRingTimeSeconds(input: KeyRingTimeInput): number {
    const sampleRate = input.sampleRate ?? REFERENCE_SAMPLE_RATE;
    const damperFirmness = input.damperFirmness ?? 1;
    const f = keyFundamentalHz({
        key: input.key,
        stretchAmount: input.stretchAmount,
        temperament: input.temperament,
    });
    const reg = Math.min(1, Math.log2(Math.max(f, 27.5) / 27.5) / 7.25);
    const base = 0.05 + 0.0002 * f + 0.000005 * f ** 1.5;
    const prompt = base + 0.58 + 0.72 * reg + 7.2 * reg ** 2.4;
    const after = base + 0.012 + 0.025 * reg + 0.105 * reg * reg;
    const lifted = damperLiftFraction(input.sustain, input.sustainThreshold);

    let felt = 0;
    if (!input.isHeld && keyHasDamper(input.key)) {
        felt = (60 / Math.sqrt(input.key)) * (1 - lifted) * damperFirmness;
    }

    let release = 0;
    if (!input.isHeld && input.sustain <= 0.5) {
        release = 1 / 0.3;
    }

    const strike = hammerStrikeRatio(input.key);
    const gain =
        (0.7 * 30 * Math.sin(Math.PI * strike) * Math.sin((2 * Math.PI * f) / sampleRate) * prompt) / (prompt - after);
    const p = Math.PI * (prompt + felt) + release;
    const a = Math.PI * (after + felt) + release;
    const levelAt = (t: number): number => Math.exp(-p * t) + gain * (Math.exp(-a * t) - Math.exp(-p * t));

    let peak = 0;
    for (let step = 0; step < 1000; step += 1) {
        peak = Math.max(peak, levelAt(step * 0.002));
    }

    let lo = 0;
    let hi = 60;
    const target = peak / 1000;
    for (let iteration = 0; iteration < 40; iteration += 1) {
        const mid = (lo + hi) / 2;
        if (levelAt(mid) > target) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    return hi;
}

export function formatSignedCents(cents: number): string {
    const fixed = cents.toFixed(1);
    if (fixed === '0.0' || fixed === '-0.0') {
        return '0.0';
    }
    if (cents > 0) {
        return `+${fixed}`;
    }
    return fixed.replaceAll('-', '\u2212');
}

function hitTestBlackKey(svgY: number): number | null {
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        if (!isBlackPianoKey(key)) {
            continue;
        }
        const rowTop = pianoKeyRowY(key);
        if (svgY >= rowTop && svgY <= rowTop + STRINGS_ROW_HEIGHT) {
            return pianoKeyToMidi(key);
        }
    }
    return null;
}

function hitTestWhiteKey(svgY: number): number | null {
    let from = STRINGS_TOP;
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        if (isBlackPianoKey(key)) {
            continue;
        }
        const to = whiteKeyBottomY(key);
        if (svgY >= from && svgY <= to) {
            return pianoKeyToMidi(key);
        }
        from = to;
    }
    return null;
}

export function hitTestVerticalKeyboard(svgX: number, svgY: number): number | null {
    if (svgX < 30 || svgX > 76 || svgY < STRINGS_TOP || svgY > STRINGS_BOTTOM) {
        return null;
    }
    if (svgX >= 46) {
        const blackHit = hitTestBlackKey(svgY);
        if (blackHit !== null) {
            return blackHit;
        }
    }
    return hitTestWhiteKey(svgY);
}

function whiteKeyBottomY(key: number): number {
    if (key === PIANO_KEY_COUNT) {
        return STRINGS_BOTTOM;
    }
    const nextRowY = pianoKeyRowY(key + 1);
    if (isBlackPianoKey(key + 1)) {
        return nextRowY + STRINGS_ROW_HEIGHT / 2;
    }
    return nextRowY;
}

export type StringsGeometryInput = {
    activeNotes: ReadonlyMap<number, number>;
    engineReady: boolean;
    stretchAmount: number;
    temperament: TemperamentIndex;
    sustain: number;
    sustainThreshold: number;
    singleLinePerKey: boolean;
};

export type VerticalKeyboardGeometryInput = {
    activeNotes: ReadonlyMap<number, number>;
    engineReady: boolean;
    sustain: number;
    sustainThreshold: number;
};

export type VerticalKeyboardGeometry = {
    whiteKeys: { restPath: string; playPath: string };
    blackKeys: { cutoutPath: string; restPath: string; playPath: string };
    feltPath: string;
    damperOpacity: string;
};

export type StringsGeometry = VerticalKeyboardGeometry & {
    gridPath: string;
    restPath: string;
    ringPath: string;
    playPath: string;
    endsPath: string;
};

function isKeyLit(key: number, activeNotes: ReadonlyMap<number, number>, engineReady: boolean): boolean {
    if (!engineReady) {
        return false;
    }
    return activeNotes.has(pianoKeyToMidi(key));
}

function buildCoursePath(key: number, fromX: number, toX: number, singleLinePerKey: boolean): string {
    const rowY = pianoKeyRowY(key);
    const startX = fromX.toFixed(2);
    const endX = toX.toFixed(2);
    if (singleLinePerKey) {
        return `M${startX} ${rowY + 2}H${endX}v2H${startX}z`;
    }
    const count = unisonStringCount(key);
    const width = count === 1 ? 2 : 1;
    let firstOffset = 1;
    if (count === 1) {
        firstOffset = 2;
    } else if (count === 2) {
        firstOffset = 1.5;
    }
    const step = count === 2 ? 2 : 1.5;
    const firstY = rowY + firstOffset;
    let path = '';
    for (let index = 0; index < count; index += 1) {
        path += `M${startX} ${firstY + index * step}H${endX}v${width}H${startX}z`;
    }
    return path;
}

function buildWhiteKeyPaths(
    activeNotes: ReadonlyMap<number, number>,
    engineReady: boolean
): { restPath: string; playPath: string } {
    let restPath = '';
    let playPath = '';
    let from = STRINGS_TOP;
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        if (isBlackPianoKey(key)) {
            continue;
        }
        const to = whiteKeyBottomY(key);
        const path = `M30 ${from + 0.5}H76V${to - 0.5}H30Z`;
        if (isKeyLit(key, activeNotes, engineReady)) {
            playPath += path;
        } else {
            restPath += path;
        }
        from = to;
    }
    return { restPath, playPath };
}

function buildBlackKeyPaths(
    activeNotes: ReadonlyMap<number, number>,
    engineReady: boolean
): { cutoutPath: string; restPath: string; playPath: string } {
    let cutoutPath = '';
    let restPath = '';
    let playPath = '';
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        if (!isBlackPianoKey(key)) {
            continue;
        }
        const rowY = pianoKeyRowY(key);
        cutoutPath += `M46 ${rowY - 1}H76V${rowY + STRINGS_ROW_HEIGHT + 1}H46Z`;
        const fg = `M47 ${rowY}H76V${rowY + STRINGS_ROW_HEIGHT}H47Z`;
        if (isKeyLit(key, activeNotes, engineReady)) {
            playPath += fg;
        } else {
            restPath += fg;
        }
    }
    return { cutoutPath, restPath, playPath };
}

function buildGridPath(heldRings: readonly number[]): string {
    let path = '';
    for (const second of [5, 10, 15]) {
        let key = 1;
        while (key < PIANO_KEY_COUNT && (heldRings[key] ?? 0) > second) {
            key += 1;
        }
        const lowestY = pianoKeyRowY(key + 1);
        const x = STRINGS_X0 + second * STRINGS_PX_PER_SEC + 0.5;
        path += `M${x} ${STRINGS_TOP}V${lowestY}M${x} ${STRINGS_BOTTOM}v4`;
    }
    return path;
}

export function buildVerticalKeyboardGeometry(input: VerticalKeyboardGeometryInput): VerticalKeyboardGeometry {
    const { activeNotes, engineReady, sustain, sustainThreshold } = input;
    let feltPath = '';

    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        const lit = isKeyLit(key, activeNotes, engineReady);
        if (keyHasDamper(key) && !lit) {
            const rowY = pianoKeyRowY(key);
            feltPath += `M81 ${rowY + 1}h7v4h-7z`;
        }
    }

    return {
        whiteKeys: buildWhiteKeyPaths(activeNotes, engineReady),
        blackKeys: buildBlackKeyPaths(activeNotes, engineReady),
        feltPath,
        damperOpacity: (1 - 0.72 * damperLiftFraction(sustain, sustainThreshold)).toFixed(3),
    };
}

export function buildStringsGeometry(input: StringsGeometryInput): StringsGeometry {
    const { activeNotes, engineReady, stretchAmount, temperament, sustain, sustainThreshold, singleLinePerKey } = input;
    const keyboard = buildVerticalKeyboardGeometry({ activeNotes, engineReady, sustain, sustainThreshold });
    const heldRings: number[] = [];
    let restPath = '';
    let ringPath = '';
    let playPath = '';
    let endsPath = '';

    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        const heldRing = keyRingTimeSeconds({
            key,
            isHeld: true,
            stretchAmount,
            temperament,
            sustain,
            sustainThreshold,
        });
        heldRings.push(heldRing);

        const rowY = pianoKeyRowY(key);
        const fullX = STRINGS_X0 + heldRing * STRINGS_PX_PER_SEC;
        const lit = isKeyLit(key, activeNotes, engineReady);

        if (!engineReady) {
            restPath += buildCoursePath(key, STRINGS_X0, fullX, singleLinePerKey);
        } else if (lit) {
            playPath += `M${STRINGS_X0} ${rowY + 1}H${fullX.toFixed(2)}v4H${STRINGS_X0}z`;
        } else {
            const releasedRing = keyRingTimeSeconds({
                key,
                isHeld: false,
                stretchAmount,
                temperament,
                sustain,
                sustainThreshold,
            });
            const upX = STRINGS_X0 + releasedRing * STRINGS_PX_PER_SEC;
            ringPath += buildCoursePath(key, STRINGS_X0, upX, singleLinePerKey);
            restPath += buildCoursePath(key, upX, fullX, singleLinePerKey);
        }

        endsPath += `M${fullX.toFixed(2)} ${rowY + 0.5}h2v5h-2z`;
    }

    return {
        ...keyboard,
        gridPath: buildGridPath(heldRings),
        restPath,
        ringPath,
        playPath,
        endsPath,
    };
}
