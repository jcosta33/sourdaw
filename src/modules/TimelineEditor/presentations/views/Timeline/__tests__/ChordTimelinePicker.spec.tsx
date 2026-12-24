import { type ReactElement } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { executeAppAction } from '#/modules/Command/useCases';

import { type ChordTrackViewState } from '../chordTrack/chordTrackModel';
import { openChordPicker, useChordTrackController } from '../chordTrack/useChordTrackController';
import { ChordTimelinePicker } from '../ChordTimelinePicker';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(() => Promise.resolve()),
}));

type HarnessProps = {
    events?: ChordTrackViewState['events'];
    scrollX?: number;
};

const Harness = ({ events = [], scrollX = 0 }: HarnessProps): ReactElement => {
    const controller = useChordTrackController({
        state: { enabled: false, events },
        pixelsPerBeat: 10,
        scrollX,
        viewportWidth: 600,
    });

    return (
        <>
            <button type="button" onClick={(event) => openChordPicker(controller, event.currentTarget)}>
                Opener
            </button>
            <ChordTimelinePicker controller={controller} />
        </>
    );
};

const open = (): HTMLElement => {
    const opener = screen.getByRole('button', { name: 'Opener' });
    fireEvent.click(opener);
    return opener;
};

/** The box the picker hangs in, which carries its horizontal position. */
const readBox = (): HTMLElement => screen.getByRole('menu').parentElement!;

describe('ChordTimelinePicker', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('offers no picker until it is opened', () => {
        render(<Harness />);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('opens with focus on its first chord and adds nothing before a choice', () => {
        render(<Harness />);

        open();

        expect(screen.getAllByRole('button', { name: 'C' })[0]).toHaveFocus();
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('adds the chosen chord at the start of an empty track, then closes and hands the focus back', async () => {
        render(<Harness />);
        const opener = open();

        fireEvent.click(screen.getAllByRole('button', { name: 'Cm' })[0]!);

        expect(executeAppAction).toHaveBeenCalledWith({
            type: 'addChordEvent',
            payload: { beat: 0, root: 0, quality: 'minor', duration: 4 },
        });
        await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
        expect(opener).toHaveFocus();
    });

    it('closes on Escape without adding, and hands the focus back', () => {
        render(<Harness />);
        const opener = open();

        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(executeAppAction).not.toHaveBeenCalled();
        expect(opener).toHaveFocus();
    });

    it('leaves the focus to an outside press that closes it', () => {
        render(<Harness />);
        const opener = open();

        fireEvent.mouseDown(document.body);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(opener).not.toHaveFocus();
    });

    it.each([
        // The next chord starts where the last one ends: beat 8, 80px in.
        { where: 'at the next beat', scrollX: 0, left: '80px' },
        { where: 'at the left edge for a beat scrolled past', scrollX: 200, left: '0px' },
        { where: 'inside the view for a beat past its right edge', scrollX: -900, left: '408px' },
    ])('hangs $where', ({ scrollX, left }) => {
        render(<Harness events={[{ id: 'c1', beat: 4, root: 0, quality: 'major', duration: 4 }]} scrollX={scrollX} />);

        open();

        expect(readBox()).toHaveStyle({ left });
    });
});
