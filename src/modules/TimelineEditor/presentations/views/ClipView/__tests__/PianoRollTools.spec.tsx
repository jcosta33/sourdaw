/**
 * One editing tool at a time. Real toolbar and real stores; only canvas drawing and pointer gestures, which jsdom
 * cannot run, are replaced, and the gestures' arguments show what a click on the canvas would do.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultStepRecordState, stepRecordStore } from '#/modules/MIDI/stores';
import { toggleStepRecordingForClip } from '#/modules/MIDI/useCases';

import { bareClipEditor } from '../../../../__tests__/pianoRollEditor';
import { usePianoRollInteractions } from '../../../hooks/usePianoRollInteractions';
import { PianoRoll } from '../PianoRoll';

vi.mock('../../../hooks/usePianoRollRenderer', () => ({
    usePianoRollRenderer: vi.fn(() => vi.fn()),
}));

vi.mock('../../../hooks/usePianoRollInteractions', () => ({
    usePianoRollInteractions: vi.fn(() => ({
        handleMouseDown: vi.fn(),
        handleMouseMove: vi.fn(),
        handleMouseUp: vi.fn(),
        handleDoubleClick: vi.fn(),
        handleKeyDown: vi.fn(),
        handleContextMenu: vi.fn(),
        ctxMenu: null,
        setCtxMenu: vi.fn(),
        hoverCursor: 'crosshair',
    })),
}));

const renderRoll = () =>
    render(
        <PianoRoll
            editor={bareClipEditor}
            clipId="clip-1"
            trackId="track-1"
            selectedNoteIds={new Set()}
            onSelectedNoteIdsChange={vi.fn()}
        />,
        { wrapper: TooltipProvider }
    );

const gestureModes = () => {
    const args = vi.mocked(usePianoRollInteractions).mock.calls.at(-1)?.[0];
    return {
        stepInput: args?.stepInput,
        chordMode: args?.chordMode,
        paintMode: args?.paintMode,
        lassoMode: args?.lassoMode,
    };
};

const none = { stepInput: false, chordMode: false, paintMode: false, lassoMode: false };

const tool = (name: string | RegExp): HTMLElement => screen.getByRole('radio', { name });

describe('Piano roll tools', () => {
    beforeEach(() => {
        stepRecordStore.set(defaultStepRecordState);
    });

    it.each([
        ['Paint', { ...none, paintMode: true }],
        ['Chord', { ...none, chordMode: true }],
        ['Lasso', { ...none, lassoMode: true }],
        ['Step input', { ...none, stepInput: true }],
    ])('arms only %s when it is chosen after another tool, and Select disarms it', (name, armed) => {
        renderRoll();
        fireEvent.click(tool('Paint'));

        fireEvent.click(tool(name));
        const chosen = gestureModes();
        fireEvent.click(tool('Select'));

        expect(chosen).toEqual(armed);
        expect(gestureModes()).toEqual(none);
    });

    it('shows step recording started elsewhere, and returns to the tool before it when it ends', () => {
        renderRoll();
        fireEvent.click(tool('Paint'));

        act(() => toggleStepRecordingForClip({ clipId: 'clip-1' }));
        const during = gestureModes();
        const checkedDuring = tool('Step input').getAttribute('aria-checked');
        act(() => toggleStepRecordingForClip({ clipId: 'clip-1' }));

        expect(during).toEqual({ ...none, stepInput: true });
        expect(checkedDuring).toBe('true');
        expect(tool('Paint')).toHaveAttribute('aria-checked', 'true');
        expect(gestureModes()).toEqual({ ...none, paintMode: true });
    });

    it('ends step recording when another tool is chosen', () => {
        renderRoll();
        fireEvent.click(tool('Step input'));

        fireEvent.click(tool('Lasso'));

        expect(stepRecordStore.value?.active).toBe(false);
        expect(gestureModes()).toEqual({ ...none, lassoMode: true });
    });
});
