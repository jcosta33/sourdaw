import { type ReactElement } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clipSelectionStore, defaultClipSelectionState, trackStore } from '#/modules/Arrangement/stores';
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

const chorus = { id: 'dev-2', name: 'Chorus', type: 'chorus', bypassed: false, parameterValues: {} };

const track: Track = {
    ...createTrack({ id: 'synth', name: 'Synth Lead', kind: 'midi', withoutDefaultDevice: true }),
    midiFx: [{ id: 'fx1', name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: {} }],
    devices: [{ id: 'dev-1', name: 'Delay', type: 'delay', bypassed: false, parameterValues: {} }, chorus],
};

/** The strip's inserts under the app shortcuts. */
const view = (shown: Track): ReactElement => (
    <>
        <Host />
        <DeviceChainSection track={shown} />
    </>
);

const row = (name: string): HTMLElement => screen.getByRole('button', { name });

const entry = (name: string): HTMLElement => screen.getByRole('menuitem', { name });

const clip: ReturnType<typeof createTrack>['clips'][number] = {
    id: 'clip-1',
    trackId: 'synth',
    name: 'Riff',
    startBeat: 0,
    endBeat: 4,
    type: 'midi',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ff0000',
    locked: false,
    muted: false,
};

/** What the app's own Delete would take: it clears this as it deletes. */
const selectedClips = (): string[] | undefined => clipSelectionStore.value?.selectedClipIds;

describe('an insert row menu under the app shortcuts', () => {
    let rerender: (ui: ReactElement) => void;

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
        const clipOwner = createTrack({ id: 'synth', name: 'Synth Lead', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ tracks: [{ ...clipOwner, clips: [clip] }], selectedTrackId: null, ghostClips: [] });
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipIds: [clip.id] });
        ({ rerender } = render(view(track)));
    });

    afterEach(() => {
        clearHandlerRegistry();
        clipSelectionStore.set(defaultClipSelectionState);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    describe.each([
        {
            name: 'Delay',
            next: 'Chorus',
            without: { ...track, devices: [chorus] },
            removal: [{ type: 'removeDevice', payload: { deviceId: 'dev-1' } }, expect.anything()] as const,
        },
        {
            name: 'Arpeggiator',
            next: 'Delay',
            without: { ...track, midiFx: [] },
            removal: [{ type: 'removeMidiFx', payload: { trackId: 'synth', fxId: 'fx1' } }] as const,
        },
    ])('removing the $name row', ({ name, next, without, removal }) => {
        it.each(['Delete', 'Backspace'])('does on %s what its menu does, and keeps the selected clips', (key) => {
            row(name).focus();

            const appKeepsTheKey = fireEvent.keyDown(row(name), { key });
            rerender(view(without));

            expect(appKeepsTheKey).toBe(false);
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(...removal);
            expect(selectedClips()).toEqual([clip.id]);
            expect(row(next)).toHaveFocus();
        });

        it('removes nothing while Delete is held, and still keeps the selected clips', () => {
            row(name).focus();

            const appKeepsTheKey = fireEvent.keyDown(row(name), { key: 'Delete', repeat: true });

            expect(appKeepsTheKey).toBe(false);
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(selectedClips()).toEqual([clip.id]);
        });

        it.each(['metaKey', 'ctrlKey', 'altKey', 'shiftKey'])('leaves Delete with %s alone', (modifier) => {
            row(name).focus();

            const untouched = fireEvent.keyDown(row(name), { key: 'Delete', [modifier]: true });

            expect(untouched).toBe(true);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('leaves the focus on the inserts when the pointer opened the menu, so Space plays', () => {
            // The row leaves while the removal that took it is still running.
            vi.mocked(executeUserAppAction).mockReturnValueOnce(new Promise(() => {}));

            fireEvent.pointerDown(row(name), { button: 2, pointerId: 1 });
            fireEvent.contextMenu(row(name));
            fireEvent.pointerDown(entry('Remove'), { pointerId: 1 });
            fireEvent.click(entry('Remove'));
            rerender(view(without));

            const inserts = screen.getByRole('region', { name: 'Inserts' });
            expect(inserts).toHaveFocus();
            expect(fireEvent.keyDown(inserts, { key: 'Tab' })).toBe(true);
            expect(fireEvent.keyDown(inserts, { key: 'ArrowRight' })).toBe(true);
            vi.mocked(executeUserAppAction).mockClear();

            const sectionKeepsTheKey = fireEvent.keyDown(inserts, { key: ' ' });

            expect(sectionKeepsTheKey).toBe(false);
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        });

        it('moves the focus to the next row when the keyboard opened the menu', () => {
            vi.mocked(executeUserAppAction).mockReturnValueOnce(new Promise(() => {}));

            row(name).focus();
            fireEvent.keyDown(row(name), { key: 'F10', shiftKey: true });
            fireEvent.click(entry('Remove'));
            rerender(view(without));

            expect(row(next)).toHaveFocus();
        });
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

    describe('pressing another row while an insert menu is open', () => {
        it('plays on Space after keyboard-opening Delay, right-clicking Chorus, and closing with Escape', () => {
            row('Delay').focus();
            fireEvent.keyDown(row('Delay'), { key: 'F10', shiftKey: true });
            expect(entry('Open in Inspector')).toHaveFocus();

            fireEvent.pointerDown(row('Chorus'), { button: 2, pointerId: 1 });
            fireEvent.mouseDown(row('Chorus'), { button: 2 });
            fireEvent.contextMenu(row('Chorus'));
            fireEvent.keyDown(entry('Open in Inspector'), { key: 'Escape' });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(row('Chorus')).toHaveFocus();
            vi.mocked(executeUserAppAction).mockClear();

            const rowStillActivates = fireEvent.keyDown(row('Chorus'), { key: ' ' });

            expect(rowStillActivates).toBe(false);
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        });

        it('plays on Space after keyboard-opening Delay and left-clicking Chorus', () => {
            row('Delay').focus();
            fireEvent.keyDown(row('Delay'), { key: 'F10', shiftKey: true });
            expect(entry('Open in Inspector')).toHaveFocus();

            fireEvent.pointerDown(row('Chorus'), { button: 0, pointerId: 1 });
            fireEvent.mouseDown(row('Chorus'), { button: 0 });
            row('Chorus').focus();

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(row('Chorus')).toHaveFocus();
            vi.mocked(executeUserAppAction).mockClear();

            const rowStillActivates = fireEvent.keyDown(row('Chorus'), { key: ' ' });

            expect(rowStillActivates).toBe(false);
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        });

        it('plays on Space after pointer right-clicking Delay, right-clicking Chorus, and closing with Escape', () => {
            fireEvent.pointerDown(row('Delay'), { button: 2, pointerId: 1 });
            fireEvent.mouseDown(row('Delay'), { button: 2 });
            fireEvent.contextMenu(row('Delay'));
            expect(entry('Open in Inspector')).toHaveFocus();

            fireEvent.pointerDown(row('Chorus'), { button: 2, pointerId: 1 });
            fireEvent.mouseDown(row('Chorus'), { button: 2 });
            fireEvent.contextMenu(row('Chorus'));
            fireEvent.keyDown(entry('Open in Inspector'), { key: 'Escape' });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(row('Chorus')).toHaveFocus();
            vi.mocked(executeUserAppAction).mockClear();

            const rowStillActivates = fireEvent.keyDown(row('Chorus'), { key: ' ' });

            expect(rowStillActivates).toBe(false);
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        });
    });
});
