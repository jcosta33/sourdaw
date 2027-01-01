import { type ReactElement, useRef } from 'react';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { executeAppActionBatch } from '#/modules/Command/useCases';
import { AI_RENDER_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';

import { timelineViewStore } from '../../../stores/timelineViewStore';
import { useTimelineInteractions } from '../useTimelineInteractions';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppActionBatch: vi.fn(() => Promise.reject(new Error('the drop is only read here'))),
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    captureProjectTransitionAuthority: () => ({ isCurrent: () => true }),
}));

const RENDER = JSON.stringify({ name: 'Take', bufferId: 'buffer-1', durationSeconds: 2 });

const Timeline = (): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const { handleFileDrop } = useTimelineInteractions(canvasRef);
    return (
        <div onDrop={handleFileDrop}>
            <canvas ref={canvasRef} />
        </div>
    );
};

/** jsdom has no DragEvent, so a mouse event carries the position. */
function dropRender(target: Element): void {
    const event = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 500, clientY: 10 });
    Object.defineProperty(event, 'dataTransfer', {
        value: { getData: (type: string) => (type === AI_RENDER_DRAG_MIME_TYPE ? RENDER : '') },
    });
    fireEvent(target, event);
}

describe('a drop on a canvas that moved during the drag', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('lands the clip where the canvas stands at the drop', async () => {
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
        const rect = vi
            .spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, 0, 1000, 500));
        const canvas = render(<Timeline />).container.querySelector('canvas')!;
        const addedClip = () => vi.mocked(executeAppActionBatch).mock.lastCall?.[0].at(-1);

        dropRender(canvas);
        await waitFor(() => expect(executeAppActionBatch).toHaveBeenCalledTimes(1));
        expect(addedClip()).toMatchObject({ type: 'addClip', payload: { startBeat: 50 } });

        // A header row comes or goes while the file is over the timeline, and the canvas moves with it.
        rect.mockReturnValue(new DOMRect(200, 11, 1000, 500));
        dropRender(canvas);
        await waitFor(() => expect(executeAppActionBatch).toHaveBeenCalledTimes(2));

        expect(addedClip()).toMatchObject({ type: 'addClip', payload: { startBeat: 30 } });
    });
});
