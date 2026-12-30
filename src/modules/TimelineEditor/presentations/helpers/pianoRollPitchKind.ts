const BLACK_KEY_PITCH_CLASSES: readonly number[] = [1, 3, 6, 8, 10];

export const isBlackKeyPitch = (pitch: number): boolean => BLACK_KEY_PITCH_CLASSES.includes(pitch % 12);

type ShadedRowInput = {
    pitch: number;
    scaleIntervals: readonly number[];
    scaleRoot: number;
};

/** A narrower scale shades the rows outside it; with all twelve pitches the black keys' rows are shaded. */
export const isShadedRow = ({ pitch, scaleIntervals, scaleRoot }: ShadedRowInput): boolean => {
    if (scaleIntervals.length < 12) {
        return !scaleIntervals.includes(((pitch % 12) - scaleRoot + 12) % 12);
    }
    return isBlackKeyPitch(pitch);
};
