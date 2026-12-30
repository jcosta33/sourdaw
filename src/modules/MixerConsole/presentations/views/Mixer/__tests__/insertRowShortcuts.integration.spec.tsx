import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';

import { DeviceChainSection } from '../DeviceChainSection';

import type { Track } from '../../../../models/TrackViewTypes';

// The real rows and menus render beside the real shortcut layer; only the use case a shortcut and a
// menu choice both end in is cut.
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(() => Promise.resolve()),
}));

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const track: Track = {
    ...createTrack({ id: 'synth', name: 'Synth Lead', kind: 'midi', withoutDefaultDevice: true }),
    midiFx: [{ id: 'fx1', name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: {} }],
    devices: [{ id: 'dev-1', name: 'Delay', type: 'delay', bypassed: false, parameterValues: {} }],
};

const row = (name: string): HTMLElement => screen.getByRole('button', { name });

const entry = (name: string): HTMLElement => screen.getByRole('menuitem', { name });

describe('an insert row menu under the app shortcuts', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectLoadFailureStore.set(null);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        // The app routes no shortcut until some command handler is registered.
        clearHandlerRegistry();
        registerHandlerMap({
            togglePlayback: {
                executionKind: 'runtime',
                undoable: false,
                execute: () => {},
                describe: () => ({ label: 'togglePlayback' }),
            },
        });
        render(
            <>
                <Host />
                <DeviceChainSection track={track} />
            </>
        );
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    describe.each(['Delay', 'Arpeggiator'])('on the %s row', (name) => {
        it.each([
            {
                way: 'Escape',
                dismiss: () => fireEvent.keyDown(entry('Bypass'), { key: 'Escape' }),
            },
            {
                way: 'a pick with the pointer',
                dismiss: () => {
                    fireEvent.pointerDown(entry('Bypass'), { pointerId: 1 });
                    fireEvent.click(entry('Bypass'));
                },
            },
        ])('plays on Space once $way closes a menu the pointer opened', ({ dismiss }) => {
            fireEvent.pointerDown(row(name), { button: 2, pointerId: 1 });
            fireEvent.contextMenu(row(name));
            dismiss();
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(row(name)).toHaveFocus();
            vi.mocked(executeUserAppAction).mockClear();

            const rowStillActivates = fireEvent.keyDown(row(name), { key: ' ' });

            expect(rowStillActivates).toBe(false);
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        });

        it.each([' ', 'Enter'])('leaves "%s" to the row once a menu the keyboard opened closes', (key) => {
            row(name).focus();
            fireEvent.keyDown(row(name), { key: 'F10', shiftKey: true });
            fireEvent.keyDown(entry('Bypass'), { key: 'Escape' });
            expect(row(name)).toHaveFocus();
            vi.mocked(executeUserAppAction).mockClear();

            const rowStillActivates = fireEvent.keyDown(row(name), { key });

            expect(rowStillActivates).toBe(true);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });
    });
});
