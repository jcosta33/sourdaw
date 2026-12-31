import { type RefObject, useEffect, useRef, useState } from 'react';

import { describeCrumbsPlayhead } from '../helpers/describeCrumbsSlices';

type CrumbsSlicePlayheadInput = {
    instanceId: string;
    frameCount: number;
    onPositionSubscribe: (instanceId: string, callback: (pos: number) => void) => () => void;
};

/**
 * Follows the newest voice. The line moves by writing its style, so only a change of slice renders.
 */
export function useCrumbsSlicePlayhead({ instanceId, frameCount, onPositionSubscribe }: CrumbsSlicePlayheadInput): {
    playingSlice: number | null;
    playheadRef: RefObject<HTMLDivElement | null>;
} {
    const playheadRef = useRef<HTMLDivElement>(null);
    const [playingSlice, setPlayingSlice] = useState<number | null>(null);

    useEffect(
        () =>
            onPositionSubscribe(instanceId, (frame) => {
                const at = describeCrumbsPlayhead(frame, frameCount);
                setPlayingSlice(at?.slice ?? null);

                const line = playheadRef.current;
                if (!line) {
                    return;
                }
                line.style.display = at ? 'block' : 'none';
                if (at) {
                    line.style.left = `${at.percent}%`;
                }
            }),
        [instanceId, frameCount, onPositionSubscribe]
    );

    return { playingSlice, playheadRef };
}
