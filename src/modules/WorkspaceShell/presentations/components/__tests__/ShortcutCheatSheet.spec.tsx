import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { isModalSurfaceOpen } from '#/utils/UI/modalSurfaces';

import { getToolShortcutKeys } from '../../../models/EditingTool';
import { ShortcutCheatSheet } from '../ShortcutCheatSheet';

function listFor(title: string): HTMLUListElement {
    const heading = screen.getByRole('heading', { level: 2, name: title });
    let sibling = heading.nextElementSibling;
    while (sibling !== null && !(sibling instanceof HTMLUListElement)) {
        sibling = sibling.nextElementSibling;
    }
    if (!(sibling instanceof HTMLUListElement)) {
        throw new TypeError(`Expected list after heading ${title}`);
    }
    return sibling;
}

function rowsOf(title: string): { keys: string; description: string }[] {
    return Array.from(listFor(title).children).map((item) => {
        const children = Array.from(item.children);
        return {
            keys: children[0]?.textContent ?? '',
            description: children[1]?.textContent ?? '',
        };
    });
}

function toolRows(): { letters: string; number: string; name: string }[] {
    return Array.from(listFor('Tools').children).map((item) => {
        const children = Array.from(item.children);
        return {
            letters: children[0]?.textContent ?? '',
            number: children[1]?.textContent ?? '',
            name: children[3]?.textContent ?? '',
        };
    });
}

function allStandardRows(): { keys: string; description: string }[] {
    const titles = screen
        .getAllByRole('heading', { level: 2 })
        .map((heading) => heading.textContent ?? '')
        .filter((title) => title !== 'Tools');
    return titles.flatMap(rowsOf);
}

describe('ShortcutCheatSheet', () => {
    it('should open when ? is pressed', () => {
        render(<ShortcutCheatSheet />);
        expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
        fireEvent.keyDown(window, { key: '?' });
        expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy();
        expect(screen.getByText('Transport')).toBeTruthy();
    });
});

describe('ShortcutCheatSheet — open/close lifecycle', () => {
    it('renders nothing when closed', () => {
        render(<ShortcutCheatSheet />);
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('closes when the Escape key is pressed while open', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });
        const dialog = screen.getByRole('dialog');
        expect(dialog).toBeTruthy();
        fireEvent.keyDown(dialog, { key: 'Escape' });
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('does not open on ? or Shift+/ when disabled, but still closes on Escape if already open', () => {
        const { rerender } = render(<ShortcutCheatSheet disabled />);
        fireEvent.keyDown(window, { key: '?' });
        expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
        fireEvent.keyDown(window, { key: '/', shiftKey: true });
        expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();

        rerender(<ShortcutCheatSheet disabled={false} />);
        fireEvent.keyDown(window, { key: '?' });
        const dialog = screen.getByRole('dialog');
        expect(dialog).toBeTruthy();

        rerender(<ShortcutCheatSheet disabled />);
        fireEvent.keyDown(dialog, { key: 'Escape' });
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('closes when the close button is clicked', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('counts as an open modal surface only while it is open', () => {
        render(<ShortcutCheatSheet />);
        expect(isModalSurfaceOpen()).toBe(false);

        fireEvent.keyDown(window, { key: '?' });
        expect(isModalSurfaceOpen()).toBe(true);

        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        expect(isModalSurfaceOpen()).toBe(false);
    });
});

describe('ShortcutCheatSheet — shortcut groups and dialog surface', () => {
    it('renders all ten shortcut section headings when open', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });
        const expectedTitles = [
            'Transport',
            'Tracks',
            'Tools',
            'Getting around',
            'Clips',
            'Project',
            'View and zoom',
            'Automation',
            'Loop Station, when armed',
            'Undo and redo',
        ];
        for (const title of expectedTitles) {
            expect(screen.getByRole('heading', { level: 2, name: title })).toBeTruthy();
        }
    });

    it('renders shortcut descriptions with key labels including Shift+F10', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });
        expect(rowsOf('Transport')).toContainEqual({ keys: 'Space', description: 'Play or pause' });
        expect(rowsOf('Undo and redo')).toContainEqual({ keys: '⌘Z', description: 'Undo' });
        expect(rowsOf('Undo and redo')).toContainEqual({ keys: '⇧F10', description: 'Undo history, on Undo' });
    });

    it('renders the Loop Station 32-key pad grid and action rows', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });
        const pads = screen.getByRole('img', {
            name: 'Keys 1 to 8, Q to I, A to K and Z to comma play tracks 1 to 8 of rows 1 to 4',
        });
        const padLabels = Array.from(pads.children).map((cell) => cell.textContent);
        expect(padLabels).toStrictEqual('12345678QWERTYUIASDFGHJKZXCVBNM,'.split(''));
        expect(rowsOf('Loop Station, when armed')).toStrictEqual([
            { keys: 'A pad', description: 'Play it' },
            { keys: '⇧ pad', description: 'Record or re-record it' },
            { keys: 'Esc', description: 'Stop all loops' },
        ]);
    });

    it('uses the shared dialog overlay without backdrop blur and sets aria-modal="true"', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });
        const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
        const overlay = document.querySelector('[data-slot="dialog-overlay"]');
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(overlay).not.toBeNull();
        expect(overlay).toHaveClass('bg-bg-scrim');
        expect(overlay?.className ?? '').not.toContain('backdrop-blur');
    });

    it('stops Delete and Backspace inside the dialog from propagating to window', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });

        const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
        const windowListener = vi.fn();
        window.addEventListener('keydown', windowListener);
        try {
            fireEvent.keyDown(dialog, { key: 'Delete' });
            fireEvent.keyDown(dialog, { key: 'Backspace' });
            expect(windowListener).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('keydown', windowListener);
        }
    });
});

describe('ShortcutCheatSheet — focus management', () => {
    it('moves focus into the dialog on open and restores it on close', async () => {
        const opener = document.createElement('button');
        document.body.append(opener);
        try {
            opener.focus();
            expect(document.activeElement).toBe(opener);

            render(<ShortcutCheatSheet />);
            fireEvent.keyDown(window, { key: '?' });

            const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
            expect(document.activeElement).toBe(dialog);

            fireEvent.keyDown(dialog, { key: 'Escape' });

            await waitFor(() => {
                expect(document.activeElement).toBe(opener);
            });
        } finally {
            opener.remove();
        }
    });
});

function splitKeyLabels(text: string): string[] {
    if (text === '') {
        return [];
    }
    return text.split(' / ');
}

describe('ShortcutCheatSheet — tool keys', () => {
    const TOOL_EXPECTED = [
        ['select', 'Select'],
        ['cut', 'Cut'],
        ['draw', 'Draw'],
        ['automation', 'Automation'],
        ['stretch', 'Stretch'],
        ['marquee', 'Marquee'],
    ] as const;

    it('shows each tool exactly the keys that select it, and no automation letter', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });

        const shown = toolRows();

        const keysShownFor = (name: string): string[] => {
            const row = shown.find((candidate) => candidate.name === name);
            if (row === undefined) {
                return [];
            }
            const letters = splitKeyLabels(row.letters);
            const numbers = splitKeyLabels(row.number);
            return [...letters, ...numbers].sort();
        };

        const actual = TOOL_EXPECTED.map(([tool, name]) => ({ tool, keys: keysShownFor(name) }));
        const expected = TOOL_EXPECTED.map(([tool]) => ({ tool, keys: [...getToolShortcutKeys(tool)].sort() }));

        expect(actual).toStrictEqual(expected);

        const letterKeys = shown.flatMap((row) => splitKeyLabels(row.letters));
        expect(letterKeys).not.toContain('A');
    });

    it('lists the store-owned shortcuts under Automation', () => {
        render(<ShortcutCheatSheet storeShortcuts={[{ keys: 'A', description: 'Cycle its visibility' }]} />);
        fireEvent.keyDown(window, { key: '?' });

        expect(rowsOf('Automation')).toContainEqual({ keys: 'A', description: 'Cycle its visibility' });
    });

    it('does not advertise bindings the keyboard handler lacks', () => {
        render(<ShortcutCheatSheet />);
        fireEvent.keyDown(window, { key: '?' });

        const shownKeys = [
            ...allStandardRows().map((row) => row.keys),
            ...toolRows().flatMap((row) => [row.letters, row.number]),
        ];

        expect(shownKeys).not.toContain('V');
        expect(shownKeys).not.toContain('⌘⇧A');
    });
});
