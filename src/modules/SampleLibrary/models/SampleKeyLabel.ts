/**
 * How a sample's key is written and spoken. The stored key uses sharps and a trailing m for minor;
 * this table turns it into the names musicians write.
 */
import { type KeyMode, readKeyParts } from './LibraryTypes';

type SampleKeyLabel = {
    /** The written name, with real flat and sharp signs. */
    symbol: string;
    /** The name read aloud by a screen reader. */
    spoken: string;
};

/** Indexed by pitch class, C = 0. */
const KEY_LABELS: Record<KeyMode, readonly SampleKeyLabel[]> = {
    major: [
        { symbol: 'C', spoken: 'C major' },
        { symbol: 'D♭', spoken: 'D flat major' },
        { symbol: 'D', spoken: 'D major' },
        { symbol: 'E♭', spoken: 'E flat major' },
        { symbol: 'E', spoken: 'E major' },
        { symbol: 'F', spoken: 'F major' },
        { symbol: 'F♯', spoken: 'F sharp major' },
        { symbol: 'G', spoken: 'G major' },
        { symbol: 'A♭', spoken: 'A flat major' },
        { symbol: 'A', spoken: 'A major' },
        { symbol: 'B♭', spoken: 'B flat major' },
        { symbol: 'B', spoken: 'B major' },
    ],
    minor: [
        { symbol: 'Cm', spoken: 'C minor' },
        { symbol: 'C♯m', spoken: 'C sharp minor' },
        { symbol: 'Dm', spoken: 'D minor' },
        { symbol: 'E♭m', spoken: 'E flat minor' },
        { symbol: 'Em', spoken: 'E minor' },
        { symbol: 'Fm', spoken: 'F minor' },
        { symbol: 'F♯m', spoken: 'F sharp minor' },
        { symbol: 'Gm', spoken: 'G minor' },
        { symbol: 'G♯m', spoken: 'G sharp minor' },
        { symbol: 'Am', spoken: 'A minor' },
        { symbol: 'B♭m', spoken: 'B flat minor' },
        { symbol: 'Bm', spoken: 'B minor' },
    ],
};

/** The written and spoken form of a stored key. A stored name that is not a key is shown as stored. */
export function sampleKeyLabel(storedKey: string): SampleKeyLabel {
    const parts = readKeyParts(storedKey);
    const label = parts === undefined ? undefined : KEY_LABELS[parts.mode][parts.pitchClass];
    return label ?? { symbol: storedKey, spoken: storedKey };
}
