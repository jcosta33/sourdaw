import { type ReactElement } from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeAppAction } from '#/modules/Command/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { ChordTimelinePicker } from '../ChordTimelinePicker';
import { type ChordTrackViewState } from '../chordTrack/chordTrackModel';
import { openChordPicker, useChordTrackController } from '../chordTrack/useChordTrackController';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(() => Promise.resolve()),
}));

type HarnessProps = {
    events?: ChordTrackViewState['events'];
};

const Harness = ({ events = [] }: HarnessProps): ReactElement => {
    const controller = useChordTrackController({
        state: { enabled: false, events },
        pixelsPerBeat: 10,
        scrollX: 0,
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

/** The box the picker hangs in, which carries its position. */
const readBox = (): HTMLElement => screen.getByRole('menu').parentElement!;

const originalProjectState = projectStore.value;

describe('ChordTimelinePicker', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        if (originalProjectState !== null) {
            projectStore.set(originalProjectState);
        }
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

        expect(executeAppAction).toHaveBeenCalledWith(
            {
                type: 'addChordEvent',
                payload: { beat: 0, root: 0, quality: 'minor', duration: 4 },
            },
            { onCommitted: expect.any(Function) }
        );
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
        { where: 'just under its opener', opener: new DOMRect(100, 50, 24, 20), left: '100px', top: '74px' },
        // 1024 by 768, less the picker's 320 by 276 and 8px of margin.
        { where: 'inside the window’s far edges', opener: new DOMRect(1000, 700, 24, 20), left: '696px', top: '484px' },
        { where: 'inside its near edges', opener: new DOMRect(-30, -40, 24, 20), left: '8px', top: '8px' },
    ])('hangs from the body $where', ({ opener: rect, left, top }) => {
        const { container } = render(<Harness />);
        vi.spyOn(screen.getByRole('button', { name: 'Opener' }), 'getBoundingClientRect').mockReturnValue(rect);

        open();

        expect(container).not.toContainElement(readBox());
        expect(readBox()).toHaveStyle({ left, top });
    });

    it('keeps the wider card inside a narrow window, and lets it scroll in a short one', () => {
        vi.stubGlobal('innerWidth', 400);
        vi.stubGlobal('innerHeight', 240);
        try {
            render(<Harness />);
            vi.spyOn(screen.getByRole('button', { name: 'Opener' }), 'getBoundingClientRect').mockReturnValue(
                new DOMRect(300, 100, 24, 20)
            );

            open();

            expect(readBox()).toHaveClass('w-80');
            expect(readBox()).toHaveStyle({ left: '72px', top: '8px' });
            expect(screen.getByRole('menu')).toHaveClass('w-80', 'max-h-[calc(100dvh-16px)]', 'overflow-y-auto');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('offers each of the twelve roots in its seven qualities, one group for each root', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 0, scaleName: 'chromatic' });
        render(<Harness />);
        open();

        const groups = within(screen.getByRole('menu', { name: 'Choose a chord' })).getAllByRole('group');
        const offered = groups.map((group) => ({
            root: group.getAttribute('aria-label'),
            chords: within(group)
                .getAllByRole('button')
                .map((chord) => chord.textContent),
        }));

        const roots = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
        expect(offered).toEqual(
            roots.map((root) => ({
                root,
                chords: ['', 'm', '7', 'maj7', 'm7', 'dim', 'sus4'].map((suffix) => `${root}${suffix}`),
            }))
        );
    });

    it.each([
        { group: 'C', chord: 'Cdim', root: 0, quality: 'dim' },
        { group: 'F#', chord: 'F#m7', root: 6, quality: 'min7' },
        { group: 'B', chord: 'Bsus4', root: 11, quality: 'sus4' },
    ])('adds root $root with quality $quality for $chord', async ({ group, chord, root, quality }) => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 0, scaleName: 'chromatic' });
        render(<Harness />);
        open();

        fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name: chord }));

        expect(executeAppAction).toHaveBeenCalledWith(
            { type: 'addChordEvent', payload: { beat: 0, root, quality, duration: 4 } },
            { onCommitted: expect.any(Function) }
        );
        await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    });

    it('stays open for a press inside it', () => {
        render(<Harness />);
        open();

        fireEvent.mouseDown(screen.getByRole('menu', { name: 'Choose a chord' }));

        expect(screen.getByRole('menu', { name: 'Choose a chord' })).toBeInTheDocument();
    });

    it('stays open for a Tab from one of its chords to the next', () => {
        render(<Harness />);
        open();

        fireEvent.keyDown(document.activeElement!, { key: 'Tab' });

        expect(screen.getByRole('menu')).toBeInTheDocument();
    });

    it.each([
        { way: 'Tab from its last chord', edge: -1, shiftKey: false, claimed: false },
        { way: 'Shift+Tab from its first', edge: 0, shiftKey: true, claimed: true },
    ])('closes on $way and leaves the focus at its opener', ({ edge, shiftKey, claimed }) => {
        render(<Harness />);
        const opener = open();
        const chords = within(screen.getByRole('menu')).getAllByRole('button');
        const from = chords.at(edge)!;
        act(() => from.focus());

        // An unclaimed Tab goes on from the opener, where the focus now stands.
        const unclaimed = fireEvent.keyDown(from, { key: 'Tab', shiftKey });

        expect(unclaimed).toBe(!claimed);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
    });

    it('spells roots with flats in F minor and dispatches numeric root', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 5, scaleName: 'minor' });
        render(<Harness />);
        open();

        const picker = screen.getByRole('menu', { name: 'Choose a chord' });
        expect(within(picker).getByRole('button', { name: 'D♭maj7' })).toBeInTheDocument();
        expect(within(picker).getByRole('button', { name: 'E♭' })).toBeInTheDocument();
        expect(within(picker).getByRole('button', { name: 'G♭' })).toBeInTheDocument();
        expect(within(picker).getByRole('button', { name: 'B♭' })).toBeInTheDocument();

        fireEvent.click(within(picker).getByRole('button', { name: 'A♭' }));
        expect(executeAppAction).toHaveBeenCalledWith(
            {
                type: 'addChordEvent',
                payload: { beat: 0, root: 8, quality: 'major', duration: 4 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    it('updates chord labels in place and preserves button focus when the project key changes', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 0, scaleName: 'chromatic' });
        render(<Harness />);
        open();

        const picker = screen.getByRole('menu', { name: 'Choose a chord' });
        const rootButton = within(picker).getByRole('button', { name: 'G#' });
        act(() => rootButton.focus());
        expect(rootButton).toHaveFocus();

        act(() => {
            projectStore.set({ ...defaultProjectStoreState, keyRoot: 5, scaleName: 'minor' });
        });

        expect(within(picker).getByRole('button', { name: 'A♭' })).toBe(rootButton);
        expect(rootButton).toHaveFocus();
    });
});
