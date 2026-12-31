import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { clipSelectionStore, defaultClipSelectionState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { MixerPanel } from '../MixerPanel';

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const clip: Track['clips'][number] = {
    id: 'clip-1',
    trackId: 'vox',
    name: 'Take 1',
    startBeat: 0,
    endBeat: 4,
    type: 'audio',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ff0000',
    locked: false,
    muted: false,
};

const tracks: Track[] = [
    {
        ...createTrack({ id: 'vox', name: 'Vox', kind: 'audio', withoutDefaultDevice: true }),
        clips: [clip],
        // A send has a menu only once it exists.
        sends: [{ busId: 'verb', level: 0.5, preFader: false }],
    },
    createTrack({ id: 'verb', name: 'Verb', kind: 'bus', withoutDefaultDevice: true }),
    createTrack({ id: 'group', name: 'Group', kind: 'vca', withoutDefaultDevice: true }),
    createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true }),
];

/** What the app's own Delete would take: it clears this as it deletes. */
const selectedClips = (): string[] | undefined => clipSelectionStore.value?.selectedClipIds;

const strip = (name: string): HTMLElement => screen.getByRole('row', { name });

const vox = () => within(strip('Vox channel'));

const togglePlayback = vi.fn();

describe('the mixer under the app Delete shortcut', () => {
    beforeEach(() => {
        togglePlayback.mockClear();
        fillCommandRegisteredPorts();
        projectLoadFailureStore.set(null);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        // The app routes no shortcut until some command handler is registered.
        clearHandlerRegistry();
        registerHandlerMap({
            togglePlayback: {
                executionKind: 'runtime',
                undoable: false,
                execute: togglePlayback,
                describe: () => ({ label: 'togglePlayback' }),
            },
            renameTrack: {
                executionKind: 'runtime',
                undoable: false,
                execute: () => {},
                describe: () => ({ label: 'renameTrack' }),
            },
        });
        workspaceStore.set({ ...defaultWorkspaceState, mixerInsertsShown: true, mixerSendsShown: true });
        trackStore.set({ tracks, selectedTrackId: 'vox', ghostClips: [] });
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipIds: [clip.id] });
        render(
            <TooltipProvider>
                <Host />
                <MixerPanel />
            </TooltipProvider>
        );
    });

    afterEach(() => {
        clearHandlerRegistry();
        workspaceStore.set(defaultWorkspaceState);
        clipSelectionStore.set(defaultClipSelectionState);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it.each([
        { what: 'a channel strip', find: () => strip('Vox channel') },
        { what: 'a bus strip', find: () => strip('Verb channel') },
        { what: 'a VCA strip', find: () => strip('Group VCA channel') },
        { what: 'the Master strip', find: () => strip('Master channel') },
        { what: 'a channel fader', find: () => screen.getByRole('slider', { name: 'Vox gain' }) },
        { what: 'a channel pan knob', find: () => screen.getByRole('slider', { name: 'Vox pan' }) },
        { what: 'a VCA fader', find: () => screen.getByRole('slider', { name: 'Group gain' }) },
        { what: 'the Master fader', find: () => screen.getByRole('slider', { name: 'Master gain' }) },
        { what: 'a mute button', find: () => vox().getByRole('button', { name: 'Mute' }) },
        { what: 'a send level', find: () => vox().getByRole('slider', { name: 'Send to Verb' }) },
        {
            what: 'a send’s Pre-fader entry',
            find: () => {
                fireEvent.keyDown(vox().getByRole('slider', { name: 'Send to Verb' }), { key: 'F10', shiftKey: true });
                return screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' });
            },
        },
        { what: 'the inserts', find: () => vox().getByRole('region', { name: 'Inserts' }) },
        { what: 'the add effect button', find: () => vox().getByRole('button', { name: 'Add effect to Vox' }) },
    ])('does nothing on Delete or Backspace on $what', ({ find }) => {
        const target = find();
        target.focus();

        fireEvent.keyDown(target, { key: 'Delete' });
        fireEvent.keyDown(target, { key: 'Backspace' });

        expect(selectedClips()).toEqual([clip.id]);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['vox', 'verb', 'group', 'master']);
    });

    it('leaves Delete and Backspace to the field that renames a strip', () => {
        fireEvent.doubleClick(vox().getByText('Vox'));
        const field = vox().getByRole('textbox');

        expect(fireEvent.keyDown(field, { key: 'Delete' })).toBe(true);
        expect(fireEvent.keyDown(field, { key: 'Backspace' })).toBe(true);
        expect(selectedClips()).toEqual([clip.id]);
    });

    it.each([
        { key: 'Enter', stripName: 'Vox channel', name: 'Vox' },
        { key: 'Escape', stripName: 'Group VCA channel', name: 'Group' },
    ])('returns focus to the strip when $key ends a rename', ({ key, stripName, name }) => {
        fireEvent.doubleClick(within(strip(stripName)).getByText(name));
        fireEvent.keyDown(within(strip(stripName)).getByRole('textbox'), { key });

        expect(document.activeElement).toBe(strip(stripName));
        fireEvent.keyDown(strip(stripName), { key: 'Delete' });
        expect(selectedClips()).toEqual([clip.id]);
    });

    it('leaves the focus where the person went to end a rename', () => {
        fireEvent.doubleClick(vox().getByText('Vox'));
        const elsewhere = screen.getByRole('slider', { name: 'Verb gain' });

        act(() => elsewhere.focus());

        expect(vox().queryByRole('textbox')).toBeNull();
        expect(document.activeElement).toBe(elsewhere);
    });

    it('still plays on Space from a focused fader', async () => {
        const fader = screen.getByRole('slider', { name: 'Vox gain' });
        fader.focus();

        fireEvent.keyDown(fader, { key: ' ', code: 'Space' });

        await vi.waitFor(() => {
            expect(togglePlayback).toHaveBeenCalledOnce();
        });
    });

    it('still deletes the selected clips on Delete away from the mixer', () => {
        fireEvent.keyDown(document.body, { key: 'Delete' });

        expect(selectedClips()).toEqual([]);
    });
});
