import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { clipSelectionStore, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, getHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { pressOutside, pressWithMouse } from '#/utils/UI/__tests__/pressWithMouse';

import { ChordTrackLane } from '../ChordTrackLane';
import { ChordTrackRow } from '../ChordTrackRow';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const Host = () => {
    useGlobalKeyboardShortcuts();
    return <ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />;
};

const RowHost = ({ onRemovedByKey }: { onRemovedByKey: () => void }) => {
    useGlobalKeyboardShortcuts();
    const { events } = useStore(chordTrackStore, { enabled: false, events: [] });
    return (
        <ChordTrackRow
            hasChords={events.length > 0}
            pixelsPerBeat={16}
            scrollX={0}
            viewportWidth={1000}
            onRemovedByKey={onRemovedByKey}
        />
    );
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

/** One audio track holding one clip, for Delete to take. */
const trackWithClip = () =>
    normalizeTrack({
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Test Clip',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                audioBufferId: 'buffer-1',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#ff0000',
                locked: false,
                muted: false,
            },
        ],
    });

const chord = () => screen.getByRole('button', { name: 'C chord at beat 4' });
const clipIds = () => trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id));

async function pressKey(key: string, code: string = key): Promise<void> {
    await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key, code });
    });
}

async function rightClick(): Promise<void> {
    const target = chord();
    pressWithMouse(target, { button: 2 });
    await act(async () => {
        fireEvent.contextMenu(target, { clientX: 70, clientY: 10 });
    });
    expect(screen.getByRole('menu')).toHaveTextContent('Delete Chord');
}

describe('chords pressed by pointer, against the real shortcut listener and action path', () => {
    beforeEach(() => {
        Container.clear();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        setArrangementEventBus(createEventBus<Record<string, never>>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('chord pointer integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 0, numerator: 4, denominator: 4 }] });
        chordTrackStore.set({
            enabled: false,
            events: [{ id: 'c1', beat: 4, duration: 4, root: 0, quality: 'major' }],
        });
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [trackWithClip()],
            selectedTrackId: 'track-1',
        });
        clipSelectionStore.set({
            ...clipSelectionStore.value!,
            selectedClipId: 'clip-1',
            selectedClipIds: ['clip-1'],
        });
        // The seeds reach project truth now, as they would have by the next frame.
        flushAutomergeStorageWrites();
        Object.assign(HTMLElement.prototype, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
        Reflect.deleteProperty(HTMLElement.prototype, 'releasePointerCapture');
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        chordTrackStore.set({ enabled: false, events: [] });
        timeSignatureMapStore.set({ changes: [] });
        projectStore.set(structuredClone(defaultProjectStoreState));
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    const renderLane = () => {
        render(<Host />, { wrapper: TooltipProvider });
        return vi.spyOn(getHandlerMap().togglePlayback!, 'execute').mockReturnValue(undefined);
    };

    it('deletes the chord whose menu is open after a right-click inside that menu, over another chord', async () => {
        chordTrackStore.set({
            enabled: false,
            events: [
                { id: 'c1', beat: 4, duration: 4, root: 0, quality: 'major' },
                { id: 'c2', beat: 12, duration: 4, root: 7, quality: 'major' },
            ],
        });
        flushAutomergeStorageWrites();
        renderLane();
        await rightClick();

        // At 16px a beat the second chord covers 192px to 256px.
        await act(async () => {
            fireEvent.contextMenu(screen.getByRole('menuitem', { name: 'Delete Chord' }), {
                clientX: 200,
                clientY: 10,
            });
        });
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Chord' }));
        });

        await expect.poll(() => chordTrackStore.value?.events.map(({ id }) => id)).toEqual(['c2']);
    });

    it.each([
        {
            way: 'by key',
            byKey: true,
            remove: async () => {
                act(() => chord().focus());
                await pressKey('Delete');
            },
        },
        {
            way: 'from its menu by pointer',
            byKey: false,
            remove: async () => {
                await rightClick();
                await act(async () => {
                    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Chord' }));
                });
            },
        },
    ])('announces the removal of the last chord $way after the lane has gone', async ({ byKey, remove }) => {
        const onRemovedByKey = vi.fn();
        render(<RowHost onRemovedByKey={onRemovedByKey} />, { wrapper: TooltipProvider });

        await remove();

        await expect.poll(() => screen.queryByRole('region', { name: 'Chord track' })).toBeNull();
        await expect.poll(() => screen.getByRole('status').textContent).toBe('Removed C chord at beat 4.');
        expect(onRemovedByKey).toHaveBeenCalledTimes(byKey ? 1 : 0);
    });

    /** A click from a key carries no click count; a pointer's carries one. */
    const clickItem = async (name: string, detail: number): Promise<void> => {
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name }), { detail });
        });
    };
    const openOptions = async (): Promise<void> => {
        act(() => screen.getByRole('button', { name: /^Chord track options/ }).focus());
        await pressKey('Enter');
    };
    const openLaneMenu = async (): Promise<void> => {
        await act(async () => {
            fireEvent.contextMenu(screen.getByRole('region', { name: 'Chord track' }), { clientX: 500, clientY: 10 });
        });
    };

    it.each([
        {
            way: 'from the options menu by key',
            byKey: true,
            open: openOptions,
            choose: async () => {
                act(() => screen.getByRole('menuitem', { name: 'Clear all chords' }).focus());
                await pressKey('Enter');
            },
        },
        {
            way: 'from the options menu by pointer',
            byKey: false,
            open: openOptions,
            choose: () => clickItem('Clear all chords', 1),
        },
        {
            way: 'from the lane menu by key',
            byKey: true,
            open: openLaneMenu,
            choose: () => clickItem('Clear all chords', 0),
        },
        {
            way: 'from the lane menu by pointer',
            byKey: false,
            open: openLaneMenu,
            choose: () => clickItem('Clear all chords', 1),
        },
    ])('announces clearing all chords $way after the lane has gone', async ({ byKey, open, choose }) => {
        const onRemovedByKey = vi.fn();
        render(<RowHost onRemovedByKey={onRemovedByKey} />, { wrapper: TooltipProvider });

        await open();
        await choose();

        await expect.poll(() => screen.queryByRole('region', { name: 'Chord track' })).toBeNull();
        await expect.poll(() => screen.getByRole('status').textContent).toBe('Removed all chords.');
        expect(onRemovedByKey).toHaveBeenCalledTimes(byKey ? 1 : 0);
    });

    it('leaves Delete to the selected clips', async () => {
        renderLane();
        pressWithMouse(chord(), { clientX: 70 });
        expect(document.body).toHaveFocus();

        await pressKey('Delete');

        await expect.poll(clipIds).toEqual([]);
        expect(chordTrackStore.value?.events).toHaveLength(1);
    });

    it('leaves Space to the transport', async () => {
        const toggled = renderLane();
        pressWithMouse(chord(), { clientX: 70 });

        await pressKey(' ', 'Space');

        await expect.poll(() => toggled.mock.calls.length).toBe(1);
    });

    it.each([
        ['Escape', () => fireEvent.keyDown(document.activeElement!, { key: 'Escape', code: 'Escape' })],
        ['a press outside', () => pressOutside()],
        ['a choice', () => fireEvent.click(screen.getByRole('menuitemradio', { name: 'minor' }))],
        ['Delete Chord', () => fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Chord' }))],
    ])('leaves Space to the transport after a right-click menu closes by %s', async (_name, close) => {
        const toggled = renderLane();
        await rightClick();

        await act(async () => {
            close();
        });

        await expect.poll(() => screen.queryByRole('menu')).toBeNull();
        expect(document.body).toHaveFocus();
        await pressKey(' ', 'Space');
        await expect.poll(() => toggled.mock.calls.length).toBe(1);
    });

    it('gives focus back to what had it before the right-click', async () => {
        renderLane();
        const options = screen.getByRole('button', { name: 'Chord track options' });
        act(() => options.focus());
        await rightClick();

        await pressKey('Escape');

        expect(options).toHaveFocus();
    });
});
