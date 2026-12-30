import { type ReactElement, useId, useLayoutEffect, useRef } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { transportStore } from '../../stores/transportStore';

type SongPlayheadProps = {
    /** CSS pixels from the parent's left edge for a song beat, or null where the line has no place. */
    resolveX: (songBeat: number) => number | null;
};

function snapToDevicePixel(x: number | null): number | null {
    if (x === null) {
        return null;
    }
    const devicePixelRatio = window.devicePixelRatio || 1;
    return Math.round(x * devicePixelRatio) / devicePixelRatio;
}

/** While stopped the store holds the position; the live ref is written after the store's notification. */
function readSongBeat(): number {
    const transport = transportStore.value;
    if (transport?.isPlaying) {
        return playheadPositionRef.current;
    }
    return transport?.playheadPosition ?? 0;
}

export function SongPlayhead({ resolveX }: SongPlayheadProps): ReactElement {
    const id = useId();
    const lineRef = useRef<HTMLDivElement | null>(null);
    // Null stands for the hidden line, which is how the element mounts.
    const writtenXRef = useRef<number | null>(null);
    const isPlaying = useStoreSelector(transportStore, (state) => state?.isPlaying ?? false);

    const paint = (): void => {
        const line = lineRef.current;
        if (!line) {
            return;
        }
        const x = snapToDevicePixel(resolveX(readSongBeat()));
        if (x === writtenXRef.current) {
            return;
        }
        writtenXRef.current = x;
        line.hidden = x === null;
        if (x !== null) {
            line.style.transform = `translate3d(${x}px, 0, 0)`;
        }
    };

    useLayoutEffect(() => {
        paint();
        const unsubscribe = transportStore.subscribe(paint);
        if (!isPlaying) {
            return unsubscribe;
        }
        const callbackId = `song-playhead-${id}`;
        animationScheduler.register(callbackId, paint);
        return () => {
            animationScheduler.unregister(callbackId);
            unsubscribe();
        };
    });

    return (
        <div
            ref={lineRef}
            hidden
            aria-hidden="true"
            data-song-playhead=""
            // The line lies on canvases that keep the theme's colours when colours are forced, so it keeps its own.
            className="pointer-events-none absolute inset-y-0 left-0 w-px bg-[var(--color-playhead)] forced-color-adjust-none"
        >
            <span className="sticky top-0 -ml-1 block h-1.5 w-[9px] bg-[var(--color-playhead)] [clip-path:polygon(0_0,100%_0,50%_100%)]" />
        </div>
    );
}
