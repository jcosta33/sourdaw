import { NOTE_NAMES } from '#/utils/noteNames';

export const LOWEST_MIDI = 21; // A0
export const NUM_KEYS = 88;
const BLACK_KEY_CLASSES = new Set([1, 3, 6, 8, 10]);

export const isBlackKey = (midi: number): boolean => BLACK_KEY_CLASSES.has(midi % 12);

/** Human-readable note name for a MIDI number, e.g. 60 -> "C4". */
export const midiToNoteName = (midi: number): string => {
    const name = NOTE_NAMES[midi % 12] ?? 'C';
    return `${name}${Math.floor(midi / 12) - 1}`;
};

/** Build the screen-reader announcement for the currently sounding notes. */
export const describeActiveNotes = (activeNotes: ReadonlyMap<number, number>): string => {
    if (activeNotes.size === 0) {
        return 'No notes playing';
    }
    const names = [...activeNotes.keys()].sort((a, b) => a - b).map(midiToNoteName);
    return `Playing ${names.join(', ')}`;
};

// Count white keys for layout
export const NUM_WHITE_KEYS = (() => {
    let count = 0;
    for (let i = 0; i < NUM_KEYS; i += 1) {
        if (!isBlackKey(LOWEST_MIDI + i)) {
            count += 1;
        }
    }
    return count;
})();

// Per-key animation state (mutated each frame, never triggers React renders).
export type KeyAnim = {
    hammerT: number; // 0..1 hammer throw progress (1 = striking)
    hammerVel: number; // velocity that triggered the hammer
    keyDepress: number; // 0..1 depression amount
    damperLift: number; // 0..1 lift amount
    stringVib: number; // 0..1 vibration energy
};

export const createKeyAnimations = (): KeyAnim[] =>
    Array.from({ length: NUM_KEYS }, () => ({
        hammerT: 0,
        hammerVel: 0,
        keyDepress: 0,
        damperLift: 0,
        stringVib: 0,
    }));

/** Pixel layout shared by the hit test and every drawn section of the model. */
export type PianoLayout = {
    bodyX: number;
    bodyY: number;
    bodyW: number;
    bodyH: number;
    skew: number;
    keyAreaY: number;
    keyAreaH: number;
    stringAreaY: number;
    stringAreaH: number;
    hammerY: number;
    hammerH: number;
    damperY: number;
    damperH: number;
    strX: number;
    strW: number;
    whiteW: number;
};

export function pianoLayout(width: number, height: number): PianoLayout {
    const margin = width * 0.04;
    const bodyX = margin;
    const bodyW = width - margin * 2;
    const bodyY = height * 0.08;
    const bodyH = height * 0.82;
    const skew = bodyW * 0.04; // perspective skew

    const keyAreaY = bodyY + bodyH * 0.72;
    const keyAreaH = bodyH * 0.22;
    const stringAreaY = bodyY + bodyH * 0.15;
    const stringAreaH = bodyH * 0.48;
    const hammerY = keyAreaY - bodyH * 0.08;
    const hammerH = bodyH * 0.05;
    const damperY = stringAreaY + stringAreaH + 2;
    const damperH = bodyH * 0.04;

    const strX = bodyX + bodyW * 0.06;
    const strW = bodyW * 0.88;
    const whiteW = (bodyW * 0.88) / NUM_WHITE_KEYS;

    return {
        bodyX,
        bodyY,
        bodyW,
        bodyH,
        skew,
        keyAreaY,
        keyAreaH,
        stringAreaY,
        stringAreaH,
        hammerY,
        hammerH,
        damperY,
        damperH,
        strX,
        strW,
        whiteW,
    };
}

function blackKeyAt(relX: number, whiteW: number): number | null {
    let whiteIdx = 0;
    for (let i = 0; i < NUM_KEYS; i += 1) {
        const midi = LOWEST_MIDI + i;
        if (!isBlackKey(midi)) {
            whiteIdx += 1;
            continue;
        }
        const bkW = whiteW * 0.65;
        const bkx = (whiteIdx - 0.5) * whiteW + (whiteW - bkW) * 0.5;
        if (relX >= bkx && relX <= bkx + bkW) {
            return midi;
        }
    }
    return null;
}

function whiteKeyAt(relX: number, whiteW: number): number | null {
    const whiteIdx = Math.floor(relX / whiteW);
    let count = 0;
    for (let i = 0; i < NUM_KEYS; i += 1) {
        const midi = LOWEST_MIDI + i;
        if (isBlackKey(midi)) {
            continue;
        }
        if (count === whiteIdx) {
            return midi;
        }
        count += 1;
    }
    return null;
}

/** Hit-test a canvas coordinate against the key region. Returns MIDI note or null. */
export function hitTestKey(canvasX: number, canvasY: number, canvasW: number, canvasH: number): number | null {
    const layout = pianoLayout(canvasW, canvasH);

    // Outside key area vertically?
    if (canvasY < layout.keyAreaY || canvasY > layout.keyAreaY + layout.keyAreaH) {
        return null;
    }

    const relX = canvasX - layout.strX;
    if (relX < 0 || relX > layout.whiteW * NUM_WHITE_KEYS) {
        return null;
    }

    const blackKeyH = layout.keyAreaH * 0.62;
    // Check black keys first (they overlap white keys in the upper region)
    if (canvasY < layout.keyAreaY + blackKeyH) {
        const blackHit = blackKeyAt(relX, layout.whiteW);
        if (blackHit !== null) {
            return blackHit;
        }
    }

    // White key: simple division
    return whiteKeyAt(relX, layout.whiteW);
}
