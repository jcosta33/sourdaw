/**
 * The keyboard under the sampler's screen: 16 keys from C2, one lane each. At the back every key is
 * as wide as its lane; in front the white keys share the room of their black neighbours, as on a piano.
 */

const LANES = 16;
/** The start of the key after the sixteenth, which plays nothing, still shows at the right edge. */
const KEYS_DRAWN = LANES + 1;
const BLACK_NOTES = new Set([1, 3, 6, 8, 10]);
const WHITE_NAMES: Record<number, string> = { 0: 'C', 2: 'D', 4: 'E', 5: 'F', 7: 'G', 9: 'A', 11: 'B' };
/** A name closer than this to the right edge, in lanes, is left out. */
const NAME_ROOM = 12 / 73;

export type CrumbsWhiteKey = {
    /** Which lane's key, counting from C2. */
    index: number;
    /** Left edge and width in lanes. */
    left: number;
    width: number;
    /** Null where the key has no room for its name. */
    name: string | null;
};

function nameKey(note: number, index: number): string {
    const letter = WHITE_NAMES[note] ?? '';
    return note === 0 ? `${letter}${2 + index / 12}` : letter;
}

function describeKeys(): { white: CrumbsWhiteKey[]; black: number[] } {
    const white: CrumbsWhiteKey[] = [];
    const black: number[] = [];
    let left = 0;

    for (let index = 0; index < KEYS_DRAWN; index++) {
        const note = index % 12;
        if (BLACK_NOTES.has(note)) {
            black.push(index);
            continue;
        }

        const width = note < 5 ? 5 / 3 : 7 / 4;
        const hasRoom = left + width / 2 < LANES - NAME_ROOM;
        white.push({ index, left, width, name: hasRoom ? nameKey(note, index) : null });
        left += width;
    }

    return { white, black };
}

export const CRUMBS_KEYS = describeKeys();
