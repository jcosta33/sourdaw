import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    updateKit,
} from '../../../stores/toasterStore';
import { getToasterPresetSummaries } from '../../../useCases/getToasterPresetSummaries';
import { ToasterPanel } from '../ToasterPanel';

const mocks = vi.hoisted(() => ({ selectToasterFactoryKit: vi.fn(), startSequencer: vi.fn() }));

vi.mock('../../../useCases/selectToasterFactoryKit', () => ({
    selectToasterFactoryKit: mocks.selectToasterFactoryKit,
}));
vi.mock('../../../useCases/startSequencer', () => ({ startSequencer: mocks.startSequencer }));

const DEVICE_ID = 'toaster-kit-list-1';
const PRESETS = getToasterPresetSummaries();
const NAMES = PRESETS.map((preset) => preset.name);

const kitsKey = (): HTMLElement => screen.getByRole('button', { name: 'Kits' });
const search = (): HTMLElement => screen.getByRole('textbox', { name: 'Search Toaster kits' });
const results = (): HTMLElement => screen.getByRole('region', { name: 'Kit results' });
const rows = (): HTMLElement[] => screen.queryAllByRole('button', { name: /^Load kit / });
const listed = (): string[] => rows().map((row) => row.getAttribute('aria-label')?.replace('Load kit ', '') ?? '');
const row = (name: string): HTMLElement => screen.getByRole('button', { name: `Load kit ${name}` });
const count = (): HTMLElement => {
    const box = document.getElementById(kitsKey().getAttribute('aria-controls') ?? '');
    if (!box) {
        throw new Error('The Kits key must name the box it opens');
    }
    return within(box).getByRole('status');
};
const type = (query: string): void => {
    fireEvent.change(search(), { target: { value: query } });
};

function openList(): void {
    registerToasterDevice(DEVICE_ID);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
    fireEvent.click(kitsKey());
}

describe('Toaster kit list layout and search', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('lists every factory kit in order, as two columns of eleven that a wide list sets side by side', () => {
        openList();

        expect(listed()).toEqual(NAMES);
        expect(NAMES).toHaveLength(22);
        const columns = [...new Set(rows().map((kit) => kit.parentElement))];
        expect(columns.map((column) => column?.childElementCount)).toEqual([11, 11]);
        expect(columns[0]?.parentElement).toHaveClass('@min-[440px]:grid-cols-2');
        expect(count()).toHaveTextContent(/^22 kits$/);
    });

    it('keeps Play and the pattern picker above the open list, and Play still starts the pattern', () => {
        openList();

        const play = screen.getByRole('button', { name: 'Play' });
        for (const tool of [play, screen.getByRole('group', { name: 'Active pattern' })]) {
            expect(tool.compareDocumentPosition(search())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        }
        fireEvent.click(play);

        expect(mocks.startSequencer).toHaveBeenCalledExactlyOnceWith(DEVICE_ID, expect.any(Number));
        expect(search()).toBeInTheDocument();
    });

    it('describes a kit row by its description and category, and keeps the whole description on hover', () => {
        openList();

        expect(row('Blank Flour')).toHaveAccessibleDescription('Playable 16-pad starter kit Starter');
        expect(row('Rye 909')).toHaveAccessibleDescription('Punchy TR-909 kit — house/techno staple 909');
        expect(screen.getByTitle('Punchy TR-909 kit — house/techno staple')).toHaveTextContent(
            'Punchy TR-909 kit — house/techno staple'
        );
    });

    it('marks the chosen kit with a flat fill and a pressed state, and no other kit', () => {
        openList();
        act(() => updateKit(DEVICE_ID, { name: 'Rye 909' }));

        const chosen = rows().filter((kit) => kit.getAttribute('aria-pressed') === 'true');

        expect(chosen.map((kit) => kit.getAttribute('aria-label'))).toEqual(['Load kit Rye 909']);
        expect(chosen[0]).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        for (const kit of rows().filter((candidate) => candidate !== chosen[0])) {
            expect(kit).not.toHaveClass('bg-choice-fill');
            expect(kit).toHaveClass('hover:bg-choice-fill-hover');
        }
    });

    it('rings a focused row with one thin line inside its edge, so the list cannot clip it', () => {
        openList();

        for (const kit of rows()) {
            expect(kit).toHaveClass('focus-visible:outline-1', 'focus-visible:-outline-offset-1');
            expect(kit).not.toHaveClass('focus-visible:outline-2');
        }
    });

    it.each([
        { part: 'a name', query: 'rye', found: ['Rye 909', 'Minimal Rye'], says: '2 kits' },
        { part: 'a category', query: 'lofi', found: ['Crusty Lo-Fi', 'SP-Twelve Crust'], says: '2 kits' },
        { part: 'a word of the description', query: 'skippy', found: ['Garage Crouton'], says: '1 kit' },
    ])('finds kits by $part and says how many', ({ query, found, says }) => {
        openList();
        const status = count();

        type(query);

        expect(listed()).toEqual(found);
        expect(status).toHaveTextContent(new RegExp(`^${says}$`));
    });

    it('says so when no kit matches', () => {
        openList();

        type('zzzz');

        expect(rows()).toEqual([]);
        expect(within(results()).getByText('No kits match your search.')).toBeInTheDocument();
        expect(count()).toHaveTextContent(/^0 kits$/);
    });

    it.each(['rye', 'skippy', 'zzzz'])('holds the room of the longest count behind the count for %s', (query) => {
        openList();
        const room = count().previousElementSibling;

        type(query);

        expect(room).toHaveTextContent(/^22 kits$/);
        expect(room).toHaveAttribute('aria-hidden', 'true');
        // Both in one grid cell, so the wider of the two sets the width.
        expect(room).toHaveClass('invisible', 'col-start-1', 'row-start-1');
        expect(count()).toHaveClass('col-start-1', 'row-start-1');
        expect(count().parentElement).toHaveClass('grid', 'justify-items-end');
    });

    it('stands the no-match message where the first name would, with the side padding of a row', () => {
        openList();
        expect(row('Blank Flour')).toHaveClass('px-2');

        type('zzzz');

        expect(screen.getByText('No kits match your search.')).toHaveClass('px-2', 'leading-[15px]', 'pt-[2.5px]');
    });

    it('clears a search on the first Escape and closes the list on the second', () => {
        openList();
        type('skippy');

        const first = fireEvent.keyDown(search(), { key: 'Escape' });

        expect(first).toBe(false);
        expect(search()).toHaveValue('');
        expect(listed()).toEqual(NAMES);

        const second = fireEvent.keyDown(search(), { key: 'Escape' });

        expect(second).toBe(false);
        expect(screen.queryByRole('textbox', { name: 'Search Toaster kits' })).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    it('closes on one Escape from a kit row, even with a search typed', () => {
        openList();
        type('rye');

        fireEvent.keyDown(row('Rye 909'), { key: 'Escape' });

        expect(screen.queryByRole('textbox', { name: 'Search Toaster kits' })).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    it('stays open after a kit is loaded, so the next one can be tried', () => {
        openList();

        fireEvent.click(row('Rye 909'));
        fireEvent.click(row('Trap Dough'));

        expect(mocks.selectToasterFactoryKit.mock.calls).toEqual(
            ['Rye 909', 'Trap Dough'].map((name) => [DEVICE_ID, PRESETS.find((preset) => preset.name === name)?.id])
        );
        expect(listed()).toEqual(NAMES);
    });
});
