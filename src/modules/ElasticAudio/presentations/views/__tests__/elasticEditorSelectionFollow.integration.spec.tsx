import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    setWarpState,
    trackStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, selectClip } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, undo } from '#/modules/Command/useCases';
import { createCrdtDoc, getCrdtDoc, registerCrdtStorageRuntime, removeCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { defaultElasticAudioState, elasticAudioStore } from '../../../stores/elasticAudio';
import { initElasticEditorSelectionFollow } from '../../../useCases/elasticAudio/initElasticEditorSelectionFollow';
import { openElasticEditor } from '../../../useCases/elasticAudio/openElasticEditor';
import { ElasticEditorPanel } from '../ElasticEditorPanel';

type WarpState = Parameters<typeof setWarpState>[1];

function warpStateWithMarker(id: string, warpedBeat: number): WarpState {
    return {
        enabled: true,
        markers: [{ id, originalBeat: warpedBeat, warpedBeat, origin: 'user', locked: false }],
        stretchMode: 'repitch',
        originalTempo: 120,
    };
}

function rawWarpState(clipId: string): WarpState | undefined {
    return getCrdtDoc<{ warpStates: { states: Record<string, WarpState> } }>('root')?.warpStates.states[clipId];
}

let stopFollowing: () => void = () => undefined;

describe('Elastic editor following the clip selection', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        clearUndoHistory();
        registerHandlerMap(getArrangementHandlers());
        projectStore.set({ ...defaultProjectStoreState, initialized: true, loading: false });
        const track = createTrack({ id: 'drums', name: 'Drums', kind: 'audio', withoutDefaultDevice: true });
        const clips = [
            { id: 'kick', name: 'Kick loop' },
            { id: 'snare', name: 'Snare loop' },
        ].map(({ id, name }): ReturnType<typeof createTrack>['clips'][number] => ({
            id,
            trackId: track.id,
            name,
            startBeat: 0,
            endBeat: 2,
            type: 'audio',
            audioBufferId: `${id}-buffer`,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#336699',
            locked: false,
            muted: false,
        }));
        trackStore.set({ tracks: [{ ...track, clips }], selectedTrackId: track.id });
        clipSelectionStore.set(defaultClipSelectionState);
        elasticAudioStore.set(defaultElasticAudioState);
        selectClip('kick');
        openElasticEditor('kick');
        setWarpState('kick', warpStateWithMarker('kick-marker', 1));
        setWarpState('snare', warpStateWithMarker('snare-marker', 1.5));
        flushAutomergeStorageWrites();
        stopFollowing = initElasticEditorSelectionFollow();
    });

    afterEach(() => {
        stopFollowing();
        cleanup();
        clearHandlerRegistry();
        clearUndoHistory();
        elasticAudioStore.set(defaultElasticAudioState);
        clipSelectionStore.set(defaultClipSelectionState);
        trackStore.set({ tracks: [], selectedTrackId: null });
        warpStateStore.set({ states: {} });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('names the edited clip and its track, and renames them when the selection moves', () => {
        render(<ElasticEditorPanel />);
        const target = screen.getByTestId('elastic-editor-target');
        expect(target).toHaveAccessibleName('Editing Kick loop on Drums');
        expect(target).toHaveTextContent(/Kick loop.*Drums/);

        act(() => selectClip('snare'));

        expect(target).toHaveAccessibleName('Editing Snare loop on Drums');
        expect(target).toHaveTextContent(/Snare loop.*Drums/);
    });

    it('keeps Quantize available on a detected clip after selecting away and back', () => {
        const detected = warpStateWithMarker('kick-transient', 1);
        setWarpState('kick', {
            ...detected,
            markers: detected.markers.map((marker) => ({ ...marker, origin: 'transient-auto' })),
        });
        flushAutomergeStorageWrites();
        render(<ElasticEditorPanel />);

        act(() => selectClip('snare'));
        expect(screen.getByRole('button', { name: 'Quantize' })).toBeDisabled();

        act(() => selectClip('kick'));
        expect(screen.getByRole('button', { name: 'Quantize' })).toBeEnabled();
    });

    it('adds a marker to the newly selected clip only, and undo restores it', async () => {
        const kickBefore = structuredClone(rawWarpState('kick'));
        const snareBefore = structuredClone(rawWarpState('snare'));
        render(<ElasticEditorPanel />);
        act(() => selectClip('snare'));

        fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        fireEvent.pointerDown(screen.getByTestId('elastic-waveform-canvas'), { clientX: 120 });

        await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(rawWarpState('snare')?.markers).toHaveLength(2);
        expect(rawWarpState('kick')).toEqual(kickBefore);

        await act(async () => {
            await undo();
        });

        expect(rawWarpState('snare')).toEqual(snareBefore);
        expect(rawWarpState('kick')).toEqual(kickBefore);
    });
});
