import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clipSelectionStore, defaultClipSelectionState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, initTimelineViewReconciliation } from '#/modules/Arrangement/useCases';

import { defaultElasticAudioState, elasticAudioStore } from '../../../stores/elasticAudio';
import { initElasticEditorSelectionFollow } from '../initElasticEditorSelectionFollow';
import { openElasticEditor } from '../openElasticEditor';

function select(selectedClipId: string | null): void {
    const selectedClipIds = selectedClipId === null ? [] : [selectedClipId];
    clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId, selectedClipIds });
}

/** Marker selection and in-flight re-detection state carried on the editor store. */
function markEditorWork(): void {
    const current = elasticAudioStore.value ?? defaultElasticAudioState;
    elasticAudioStore.set({ ...current, selectedMarkerIds: ['marker'], redetectingClipId: 'a' });
}

const stops: (() => void)[] = [];

function startFollowing(): () => void {
    const stop = initElasticEditorSelectionFollow();
    stops.push(stop);
    return stop;
}

describe('initElasticEditorSelectionFollow', () => {
    beforeEach(() => {
        clipSelectionStore.set(defaultClipSelectionState);
        elasticAudioStore.set(defaultElasticAudioState);
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    afterEach(() => {
        for (const stop of stops.splice(0)) {
            stop();
        }
        clipSelectionStore.set(defaultClipSelectionState);
        elasticAudioStore.set(defaultElasticAudioState);
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('opens the newly selected clip with marker selection reset and preserves redetectingClipId', () => {
        select('a');
        openElasticEditor('a');
        markEditorWork();
        startFollowing();

        select('b');

        expect(elasticAudioStore.value).toEqual({
            ...defaultElasticAudioState,
            openClipId: 'b',
            redetectingClipId: 'a',
        });
    });

    it('stays put on selection writes that keep the selected clip', () => {
        select('a');
        openElasticEditor('c');
        markEditorWork();
        startFollowing();

        clipSelectionStore.set({
            selectedClipId: 'a',
            selectedClipIds: ['a', 'b'],
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['track'] },
        });

        expect(elasticAudioStore.value).toEqual({
            ...defaultElasticAudioState,
            openClipId: 'c',
            selectedMarkerIds: ['marker'],
            redetectingClipId: 'a',
        });
    });

    it('keeps the open clip when the selection is cleared', () => {
        select('a');
        openElasticEditor('a');
        startFollowing();

        select(null);

        expect(elasticAudioStore.value?.openClipId).toBe('a');
    });

    it('opens nothing while no editor is open', () => {
        startFollowing();

        select('a');

        expect(elasticAudioStore.value).toEqual(defaultElasticAudioState);
    });

    it('keeps an explicit open on an unselected clip until the selection next changes', () => {
        select('a');
        startFollowing();

        openElasticEditor('c');
        expect(elasticAudioStore.value?.openClipId).toBe('c');
        select('b');

        expect(elasticAudioStore.value?.openClipId).toBe('b');
    });

    it('keeps the marker selection when the newly selected clip is already open', () => {
        select('a');
        openElasticEditor('b');
        markEditorWork();
        startFollowing();

        select('b');

        expect(elasticAudioStore.value?.selectedMarkerIds).toEqual(['marker']);
    });

    it('keeps the marker selection when the open clip is cleared and selected again', () => {
        select('a');
        openElasticEditor('a');
        markEditorWork();
        startFollowing();

        select(null);
        select('a');

        expect(elasticAudioStore.value?.openClipId).toBe('a');
        expect(elasticAudioStore.value?.selectedMarkerIds).toEqual(['marker']);
    });

    it('follows another clip selected after a clear', () => {
        select('a');
        openElasticEditor('a');
        startFollowing();

        select(null);
        select('b');

        expect(elasticAudioStore.value?.openClipId).toBe('b');
    });

    it('follows the clip selected before a clear when an explicit open moved the editor meanwhile', () => {
        select('a');
        openElasticEditor('a');
        startFollowing();

        select(null);
        openElasticEditor('b');
        select('a');

        expect(elasticAudioStore.value?.openClipId).toBe('a');
    });

    it('stops following once unsubscribed', () => {
        select('a');
        openElasticEditor('a');
        const stop = startFollowing();

        stop();
        select('b');

        expect(elasticAudioStore.value?.openClipId).toBe('a');
    });

    it('follows the reconciled primary clip when the written one does not exist', () => {
        const track = createTrack({ id: 'track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        const clips = ['a', 'b'].map((id): ReturnType<typeof createTrack>['clips'][number] => ({
            id,
            trackId: track.id,
            name: id,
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
        select('a');
        openElasticEditor('a');
        stops.push(initTimelineViewReconciliation());
        startFollowing();

        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipId: 'missing',
            selectedClipIds: ['missing', 'b'],
        });

        expect(clipSelectionStore.value?.selectedClipId).toBe('b');
        expect(elasticAudioStore.value?.openClipId).toBe('b');
    });
});
