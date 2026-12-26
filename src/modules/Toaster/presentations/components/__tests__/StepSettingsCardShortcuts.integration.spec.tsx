import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { shortcutStore } from '#/modules/CommandInterface/stores';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { openCardByKeyboard, renderStepGrid } from '../../../__tests__/renderStepGrid';

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const initialShortcuts = shortcutStore.value;

/** Gives one app shortcut the key under test, so a leak would open the mixer. */
function bindMixerTo(combo: string): void {
    const state = shortcutStore.value;
    if (!state) {
        throw new Error('Expected the shortcut store to hold its defaults');
    }
    // Play, stop and loop hold some of these keys by default and would be matched first.
    const customMappings = {
        'transport.togglePlayback': [],
        'transport.stopPlayback': [],
        'transport.toggleLoop': [],
        'workspace.toggleMixer': [combo],
    };
    shortcutStore.set({ ...state, customMappings });
}

function isMixerOpen(): boolean | undefined {
    return workspaceStore.value?.mixerOpen;
}

/** Proves the binding is live from the workspace, then puts the mixer back. */
function expectWorkspaceToAnswer(init: KeyboardEventInit): void {
    const before = isMixerOpen();
    fireEvent.keyDown(document.body, init);
    expect(isMixerOpen()).toBe(!before);
    fireEvent.keyDown(document.body, init);
}

describe('the step settings card under the app shortcuts', () => {
    beforeEach(() => {
        projectLoadFailureStore.set(null);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        workspaceStore.set(structuredClone(defaultWorkspaceState));
        // The app routes no shortcut until some command handler is registered.
        clearHandlerRegistry();
        registerHandlerMap({
            togglePlayback: { undoable: false, execute: () => {}, describe: () => ({ label: 'togglePlayback' }) },
        });
        render(<Host />);
    });

    afterEach(() => {
        shortcutStore.set(initialShortcuts ?? null);
        clearHandlerRegistry();
    });

    it.each([
        ['ArrowLeft', 'ArrowLeft'],
        ['ArrowRight', 'ArrowRight'],
        ['ArrowUp', 'ArrowUp'],
        ['ArrowDown', 'ArrowDown'],
        ['Home', 'Home'],
        ['End', 'End'],
        ['Enter', 'Enter'],
        ['Space', ' '],
        ['Escape', 'Escape'],
    ])('keeps %s from the app', (combo, key) => {
        bindMixerTo(combo);
        renderStepGrid();
        expectWorkspaceToAnswer({ key });

        openCardByKeyboard(screen.getByTestId('toaster-step-0-4'));
        const before = isMixerOpen();
        fireEvent.keyDown(document.activeElement ?? document.body, { key });

        expect(isMixerOpen()).toBe(before);
    });

    it.each([
        ['ArrowUp', 0.85],
        ['ArrowDown', 0.75],
    ])('changes only the strength on Alt and %s over a step', (key, velocity) => {
        bindMixerTo(`alt+${key}`);
        const { writes, cell } = renderStepGrid({ step: { active: true, velocity: 0.8 } });
        expectWorkspaceToAnswer({ key, altKey: true });

        cell.focus();
        const before = isMixerOpen();
        fireEvent.keyDown(cell, { key, altKey: true });

        expect(isMixerOpen()).toBe(before);
        expect(writes.onSetVelocity).toHaveBeenCalledExactlyOnceWith(0, 4, expect.closeTo(velocity));
    });

    it('only opens the card on L over a step', () => {
        bindMixerTo('l');
        const { cell } = renderStepGrid();
        expectWorkspaceToAnswer({ key: 'l' });

        const before = isMixerOpen();
        openCardByKeyboard(cell);

        expect(isMixerOpen()).toBe(before);
    });
});
