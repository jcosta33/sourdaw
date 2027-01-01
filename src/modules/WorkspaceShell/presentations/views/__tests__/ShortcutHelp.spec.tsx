import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { shortcutStore } from '#/modules/CommandInterface/stores';

import { ShortcutHelp } from '../ShortcutHelp';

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

function automationRows(): { keys: string; description: string }[] {
    return rowsOf('Automation');
}

function setCustomMappings(customMappings: Record<string, string[]>): void {
    act(() => {
        shortcutStore.set({ definitions: shortcutStore.value?.definitions ?? [], customMappings });
    });
}

function allRows(): { keys: string; description: string }[] {
    const titles = screen
        .getAllByRole('heading', { level: 2 })
        .map((heading) => heading.textContent ?? '')
        .filter((title) => title !== 'Tools');
    return titles.flatMap(rowsOf);
}

describe('ShortcutHelp', () => {
    beforeEach(() => {
        setCustomMappings({});
    });

    afterEach(() => {
        cleanup();
        setCustomMappings({});
    });

    it('shows A and ⌘⇧A under Automation with the mockup descriptions', () => {
        render(<ShortcutHelp />);
        fireEvent.keyDown(window, { key: '?' });

        expect(automationRows()).toContainEqual({ keys: 'A', description: 'Cycle its visibility' });
        expect(automationRows()).toContainEqual({ keys: '⌘⇧A', description: 'Show its panel' });
        expect(screen.getAllByText('Automation')).toHaveLength(2);
    });

    it('lists the Cmd+Shift+A combo only on the Show its panel row', () => {
        render(<ShortcutHelp />);
        fireEvent.keyDown(window, { key: '?' });

        const owners = allRows().filter((row) => row.keys === '⌘⇧A');

        expect(owners).toStrictEqual([{ keys: '⌘⇧A', description: 'Show its panel' }]);
    });

    it('follows a user remap of the shortcut', () => {
        setCustomMappings({ 'view.cycleAutomationVisibility': ['alt+u'] });
        render(<ShortcutHelp />);
        fireEvent.keyDown(window, { key: '?' });

        expect(automationRows()).toContainEqual({ keys: '⌥U', description: 'Cycle its visibility' });
        expect(automationRows()).not.toContainEqual({ keys: 'A', description: 'Cycle its visibility' });
    });

    it('renders a remapped combo compactly with the same keycap symbols', () => {
        setCustomMappings({ 'workspace.showAutomationPanel': ['mod+Backspace'] });
        render(<ShortcutHelp />);
        fireEvent.keyDown(window, { key: '?' });

        expect(automationRows()).toContainEqual({ keys: '⌘⌫', description: 'Show its panel' });
    });

    it('reports open state to the shell', () => {
        const states: boolean[] = [];
        render(<ShortcutHelp onOpenChange={(open) => states.push(open)} />);
        act(() => {
            fireEvent.keyDown(window, { key: '?' });
        });

        expect(states).toStrictEqual([true]);
    });
});
