/**
 * Dragging on the filter picture: across is the cutoff, up and down the resonance, both counted from the values
 * held at the press, so a press alone moves nothing.
 */
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type ReadPatchValue } from './readPatchValue';
import { type PictureDragHandlers, type PictureGesture, usePictureDrag } from './usePictureDrag';

const MIN_RESONANCE = 0.5;
const MAX_RESONANCE = 20;
/** How far the resonance moves over the picture's whole height. */
const RESONANCE_PER_HEIGHT = 20;

type Values = { cutoff: number; resonance: number };

type Writers = {
    onCutoffChange: (cutoff: number) => void;
    onResonanceChange: (resonance: number) => void;
};

type FilterDragOptions = Values &
    Writers & {
        readPatchValue: ReadPatchValue;
    };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** An axis the pointer has not moved along keeps the held value exactly. */
function draggedValues(held: Values, across: number, up: number): Values {
    let { cutoff, resonance } = held;

    if (across !== 0) {
        const moved = cutoff * (MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ) ** across;
        cutoff = Math.round(clamp(moved, MIN_AUDIBLE_FREQ_HZ, MAX_AUDIBLE_FREQ_HZ));
    }
    if (up !== 0) {
        const moved = clamp(resonance + up * RESONANCE_PER_HEIGHT, MIN_RESONANCE, MAX_RESONANCE);
        resonance = Math.round(moved * 10) / 10;
    }

    return { cutoff, resonance };
}

export function useFilterDrag({
    cutoff,
    resonance,
    onCutoffChange,
    onResonanceChange,
    readPatchValue,
}: FilterDragOptions): PictureDragHandlers {
    const begin = (_event: unknown, { width, height }: DOMRect): PictureGesture<Values, Writers> => {
        const held = { cutoff, resonance };

        return {
            held,
            valuesAt: (across, up) => draggedValues(held, across / width, up / height),
            read: () => ({ cutoff: readPatchValue('filterCutoff'), resonance: readPatchValue('filterResonance') }),
            send: (next, sent, write) => {
                if (next.cutoff !== sent.cutoff) {
                    write.onCutoffChange(next.cutoff);
                }
                if (next.resonance !== sent.resonance) {
                    write.onResonanceChange(next.resonance);
                }
            },
        };
    };

    return usePictureDrag(begin, { onCutoffChange, onResonanceChange });
}
