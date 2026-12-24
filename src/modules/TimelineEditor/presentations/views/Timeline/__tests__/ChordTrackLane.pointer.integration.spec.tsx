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
import { clipSelectionStore, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { clearHandlerRegistry, getHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';
import { pressOutside, pressWithMouse } from '#/utils/UI/__tests__/pressWithMouse';

import { ClipDummy } from '../../../../../Arrangement/__tests__/ClipDummy';
import { TrackDummy } from '../../../../../Arrangement/__tests__/TrackDummy';
import { ChordTrackLane } from '../ChordTrackLane';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const Host = () => {
    useGlobalKeyboardShortcuts();
    return <ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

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
        setNotificationEventBus(createEventBus());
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
        timeSignatureMapStore.set({ changes: [{ beat: 0, numerator: 4, denominator: 4 }] });
        chordTrackStore.set({
            enabled: false,
            events: [{ id: 'c1', beat: 4, duration: 4, root: 0, quality: 'major' }],
        });
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [TrackDummy.create({ clips: [ClipDummy.create({ id: 'clip-1' })] })],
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
