import { type ReactElement, useEffect, useRef } from 'react';

import { type LoopSlot } from '../../stores/loopStationStore';
import { createSlotPlaybackProgressReader } from '../../useCases/loopStation/createSlotPlaybackProgressReader';

/**
 * The hand that goes round with a playing loop. It is its own layer and only its transform changes, so the
 * sound drawn under it is not repainted.
 */
export const LoopSlotHand = ({ slot }: { slot: LoopSlot }): ReactElement => {
    const handRef = useRef<SVGSVGElement>(null);

    useEffect(() => {
        let readPlayback: ReturnType<typeof createSlotPlaybackProgressReader> = null;
        let raf = 0;
        const turn = (): void => {
            // A voice can start, or be replaced, after the slot already says it is playing.
            readPlayback ??= createSlotPlaybackProgressReader(slot.id);
            const progress = readPlayback?.() ?? null;
            if (progress === null) {
                readPlayback = null;
            }
            const hand = handRef.current;
            if (hand) {
                hand.style.visibility = progress === null ? 'hidden' : 'visible';
                hand.style.transform = `rotate(${((progress?.fraction ?? 0) * 360).toFixed(2)}deg)`;
            }
            raf = window.requestAnimationFrame(turn);
        };
        turn();
        return () => window.cancelAnimationFrame(raf);
    }, [slot]);

    return (
        <svg
            ref={handRef}
            viewBox="0 0 54 54"
            aria-hidden="true"
            data-hand=""
            className="pointer-events-none invisible absolute inset-0 size-full will-change-transform"
        >
            {/* A strip of the floor under the hand keeps it off the sound it crosses. */}
            <path d="M27 14.5V2.5" strokeWidth="5" className="stroke-recess-floor forced-colors:stroke-[Canvas]" />
            <path
                d="M27 14.5V1.8"
                strokeWidth="1.5"
                className="stroke-text-primary forced-colors:stroke-[CanvasText]"
            />
        </svg>
    );
};
