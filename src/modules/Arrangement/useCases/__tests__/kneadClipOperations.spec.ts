import { beforeEach, describe, expect, it } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { trackStore } from '../../stores/trackStore';
import { updateKneadClipAudio } from '../updateKneadClipAudio';
import { updateKneadClipState } from '../updateKneadClipState';

const state = { blobs: [], retuneSpeedMs: 25, humanizePercent: 40, formantPreserve: true };
function clip() {
    return trackStore.value!.tracks[0]!.clips[0]!;
}

describe('Arrangement Knead operations', () => {
    beforeEach(() => {
        const source = ClipDummy.create({
            id: 'c1',
            trackId: 't1',
            type: 'audio',
            fileId: 'source.wav',
            audioBufferId: 'source-buffer',
            name: 'kept',
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 't1', kind: 'audio', clips: [source] })],
            selectedTrackId: null,
        });
    });
    it('updates an eligible source while preserving unrelated clip fields', () => {
        expect(
            updateKneadClipAudio('c1', {
                kind: 'render',
                expectedFileId: 'source.wav',
                expectedAudioBufferId: 'source-buffer',
                fileId: 'render.wav',
                audioBufferId: 'render-buffer',
            })
        ).toBe(true);
        expect(clip()).toMatchObject({ fileId: 'render.wav', audioBufferId: 'render-buffer', name: 'kept' });
        expect(updateKneadClipState('c1', state)).toBe(true);
        expect(clip().kneadState).toEqual(state);
        expect(clip()).toMatchObject({
            fileId: 'render.wav',
            audioBufferId: 'render-buffer',
            name: 'kept',
            kneadState: state,
        });
    });
    it('refuses mismatched, missing and non-audio targets without replacing the store', () => {
        const before = trackStore.value;
        expect(
            updateKneadClipAudio('c1', {
                kind: 'render',
                expectedFileId: 'other.wav',
                expectedAudioBufferId: 'source-buffer',
                fileId: 'render.wav',
                audioBufferId: 'render-buffer',
            })
        ).toBe(false);
        expect(updateKneadClipState('missing', state)).toBe(false);
        expect(trackStore.value).toBe(before);
        const track = before!.tracks[0]!;
        trackStore.set({ ...before!, tracks: [{ ...track, clips: [{ ...clip(), type: 'midi' }] }] });
        const midi = trackStore.value;
        expect(
            updateKneadClipAudio('c1', {
                kind: 'restore',
                fileId: 'old.wav',
                audioBufferId: null,
                assetHash: undefined,
            })
        ).toBe(false);
        expect(updateKneadClipState('c1', state)).toBe(false);
        expect(trackStore.value).toBe(midi);
    });
    it('refuses an ineligible track and a changed buffer without publishing', () => {
        const before = trackStore.value!;
        expect(
            updateKneadClipAudio('c1', {
                kind: 'render',
                expectedFileId: 'source.wav',
                expectedAudioBufferId: 'changed',
                fileId: 'render.wav',
                audioBufferId: 'render-buffer',
            })
        ).toBe(false);
        expect(trackStore.value).toBe(before);
        const track = before.tracks[0]!;
        const legacyTrack = TrackDummy.create({ id: track.id, clips: track.clips });
        Object.defineProperty(legacyTrack, 'kind', { configurable: true, enumerable: true, value: 'vca' });
        trackStore.set({ ...before, tracks: [legacyTrack] });
        const ineligible = trackStore.value;
        expect(
            updateKneadClipAudio('c1', {
                kind: 'restore',
                fileId: 'old.wav',
                audioBufferId: null,
                assetHash: undefined,
            })
        ).toBe(false);
        expect(updateKneadClipState('c1', state)).toBe(false);
        expect(trackStore.value).toBe(ineligible);
    });

    it('distinguishes an absent, removed and replaced audio buffer on inverse replay', () => {
        const restore = (fileId: string, audioBufferId: string | null | undefined) =>
            updateKneadClipAudio('c1', { kind: 'restore', fileId, audioBufferId, assetHash: undefined });

        expect(restore('first.wav', undefined)).toBe(true);
        expect(clip().audioBufferId).toBe('source-buffer');
        expect(restore('second.wav', null)).toBe(true);
        expect(Object.hasOwn(clip(), 'audioBufferId')).toBe(false);
        expect(restore('third.wav', 'restored')).toBe(true);
        expect(clip().audioBufferId).toBe('restored');
    });

    it('drops the asset hash on render and restores, keeps or removes it on inverse replay', () => {
        const restore = (assetHash: string | null | undefined) =>
            updateKneadClipAudio('c1', {
                kind: 'restore',
                fileId: 'source.wav',
                audioBufferId: 'source-buffer',
                assetHash,
            });

        expect(restore('original-hash')).toBe(true);
        expect(clip().assetHash).toBe('original-hash');
        expect(restore(undefined)).toBe(true);
        expect(clip().assetHash).toBe('original-hash');
        expect(
            updateKneadClipAudio('c1', {
                kind: 'render',
                expectedFileId: 'source.wav',
                expectedAudioBufferId: 'source-buffer',
                fileId: undefined,
                audioBufferId: 'render-buffer',
            })
        ).toBe(true);
        expect(Object.hasOwn(clip(), 'assetHash')).toBe(false);
        expect(restore('original-hash')).toBe(true);
        expect(restore(null)).toBe(true);
        expect(Object.hasOwn(clip(), 'assetHash')).toBe(false);
    });
});
