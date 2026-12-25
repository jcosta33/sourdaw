/**
 * Dragging on the filter picture: across is the cutoff, up and down the resonance, both counted from the values
 * held at the press.
 */
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { usePictureDrag, type PictureDragHandlers, type PicturePointer, type PicturePress } from './usePictureDrag';

const MIN_RESONANCE = 0.5;
const MAX_RESONANCE = 20;
/** How far the resonance moves over the picture's whole height. */
const RESONANCE_PER_HEIGHT = 20;

type Values = { cutoff: number; resonance: number };

type FilterDragOptions = Values & {
    onCutoffChange: (cutoff: number) => void;
    onResonanceChange: (resonance: number) => void;
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** An axis the pointer has not moved along keeps the held value exactly. */
function draggedValues(held: Values, press: PicturePress, pointer: PicturePointer): Values {
    const across = (pointer.clientX - press.clientX) / press.width;
    const up = (press.clientY - pointer.clientY) / press.height;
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
}: FilterDragOptions): PictureDragHandlers {
    return usePictureDrag((press) => {
        const held = { cutoff, resonance };
        let sent = held;

        function send(next: Values): void {
            if (next.cutoff !== sent.cutoff) {
                onCutoffChange(next.cutoff);
            }
            if (next.resonance !== sent.resonance) {
                onResonanceChange(next.resonance);
            }
            sent = next;
        }

        return {
            moveTo: (pointer) => send(draggedValues(held, press, pointer)),
            cancel: () => send(held),
        };
    });
}
