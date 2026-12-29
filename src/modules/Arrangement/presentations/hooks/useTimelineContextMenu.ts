import { type MouseEvent, useState } from 'react';

import { selectClip } from '../../useCases/clipSelection/selectClip';
import { hitTestClip } from '../../useCases/timelineInteractions/hitTestClip/hitTestClip';
import { hitTestTrack } from '../../useCases/timelineInteractions/hitTestClip/hitTestTrack';
import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';

type ClipMenuState = { kind: 'clip'; x: number; y: number; clipId: string; trackId: string; splitBeat: number };
type EmptyMenuState = { kind: 'empty'; x: number; y: number; trackId: string | null; beat: number };
export type ContextMenuState = ClipMenuState | EmptyMenuState | null;

type TimelineContextMenuInput = {
    getCanvasCoords: (event: MouseEvent<HTMLCanvasElement>) => { x: number; y: number };
    getBeatFromX: (x: number) => number;
    hasActiveGesture: () => boolean;
};

/**
 * Owns the timeline context-menu state and what opening it selects. The menu's
 * rendered actions remain the view's concern.
 */
export function useTimelineContextMenu(input: TimelineContextMenuInput) {
    const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);

    const handleContextMenu = (event: MouseEvent<HTMLCanvasElement>) => {
        event.preventDefault();
        // macOS Ctrl+click raises this with the primary button, after its own
        // press has already armed a gesture, so only other buttons are ignored.
        if (input.hasActiveGesture() && event.button !== 0) {
            return;
        }
        const { x, y } = input.getCanvasCoords(event);
        const hit = hitTestClip(x, y);
        if (hit) {
            selectTrack(hit.trackId);
            selectClip(hit.clipId);
            setContextMenu({
                kind: 'clip',
                x: event.clientX,
                y: event.clientY,
                clipId: hit.clipId,
                trackId: hit.trackId,
                splitBeat: input.getBeatFromX(x),
            });
        } else {
            setContextMenu({
                kind: 'empty',
                x: event.clientX,
                y: event.clientY,
                trackId: hitTestTrack(y),
                beat: Math.floor(input.getBeatFromX(x)),
            });
        }
    };

    return { contextMenu, setContextMenu, handleContextMenu };
}
