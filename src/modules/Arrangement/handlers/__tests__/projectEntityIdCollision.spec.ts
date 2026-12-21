import { beforeEach, describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { defaultTrackState, type Track } from '../../stores/trackStore';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';
import { handleAddClip } from '../clip/handleAddClip';
import { hasAnyProjectEntityIdCollision, hasProjectEntityIdCollision } from '../projectEntityIdCollision';

function contextFor(action: AppAction, prefix: readonly AppAction[] = []) {
    return { actions: [...prefix, action], actionIndex: prefix.length };
}

function seed(tracks: readonly Track[], ghostClips: Track['clips'] = []): void {
    setTrackStoreState({ ...defaultTrackState, tracks: [...tracks], ghostClips: [...ghostClips] });
}

function restoreTrackAction(track: Track): Extract<AppAction, { type: 'restoreTrack' }> {
    return {
        type: 'restoreTrack',
        payload: {
            trackId: track.id,
            trackSnapshot: track,
            trackName: track.name,
            trackKind: track.kind,
            trackGain: track.gain,
            trackParentId: track.parentId,
            trackIndex: 0,
            wasSelected: false,
            routingPatches: [],
            automationLaneSnapshots: [],
            clipSatellites: [],
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            takeLaneSnapshots: [],
            sidechainRouteSnapshots: [],
            ownedModulatorSnapshots: [],
            incomingModulationMappingSnapshots: [],
        },
    };
}

function clipAction(id: string): Extract<AppAction, { type: 'addClip' }> {
    return {
        type: 'addClip',
        payload: { id, trackId: 'track-live', startBeat: 0, endBeat: 4, name: 'Clip', type: 'audio' },
    };
}

function restoreAlternativeStateAction(
    trackId: string,
    replacement: {
        alternatives: readonly { id: string; name: string; clips: Track['clips'] }[];
        activeAlternativeId: string;
        clips: Track['clips'];
    }
): Extract<AppAction, { type: 'restoreTrackAlternativeState' }> {
    return {
        type: 'restoreTrackAlternativeState',
        payload: { trackId, expected: replacement, replacement },
    };
}

describe('hasProjectEntityIdCollision', () => {
    beforeEach(() => {
        seed([]);
    });

    it.each([
        ['track', 'id-track'],
        ['device', 'id-device'],
        ['midi fx', 'id-midi-fx'],
        ['clip', 'id-clip'],
        ['alternative', 'id-alternative'],
        ['alternative clip', 'id-alternative-clip'],
    ])('sees an id held by a %s', (_kind, id) => {
        seed([
            TrackDummy.create({
                id: 'id-track',
                devices: [{ id: 'id-device', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
                midiFx: [
                    {
                        id: 'id-midi-fx',
                        type: 'arp',
                        name: 'Arp',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
                clips: [ClipDummy.create({ id: 'id-clip', trackId: 'id-track' })],
                activeAlternativeId: 'alt-live',
                alternatives: [
                    { id: 'alt-live', name: 'Active', clips: [] },
                    {
                        id: 'id-alternative',
                        name: 'Inactive',
                        clips: [ClipDummy.create({ id: 'id-alternative-clip', trackId: 'id-track' })],
                    },
                ],
            }),
        ]);

        expect(hasProjectEntityIdCollision(id)).toBe(true);
    });

    it('sees an id held by a ghost clip', () => {
        seed([], [ClipDummy.create({ id: 'id-ghost', trackId: 'ghost-track' })]);
        expect(hasProjectEntityIdCollision('id-ghost')).toBe(true);
    });

    it('accepts an unused id and refuses an empty id', () => {
        seed([TrackDummy.create({ id: 'track-live' })]);
        expect(hasProjectEntityIdCollision('unused-id')).toBe(false);
        expect(hasProjectEntityIdCollision('')).toBe(true);
    });

    it('sees an id introduced by an earlier batch action', () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const earlier = clipAction('clip-introduced');
        const current = clipAction('clip-introduced');
        expect(hasProjectEntityIdCollision('clip-introduced', contextFor(current, [earlier]))).toBe(true);
    });

    it('sees a device id introduced by an earlier batch action', () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const earlier: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 'track-live', deviceType: 'builtin-eq', deviceId: 'device-introduced' },
        };
        const current = clipAction('clip-other');
        expect(hasProjectEntityIdCollision('device-introduced', contextFor(current, [earlier]))).toBe(true);
    });

    it('refuses a same-batch duplicate', () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const earlier = clipAction('clip-duplicate');
        const current = clipAction('clip-duplicate');
        expect(hasProjectEntityIdCollision('clip-duplicate', contextFor(current, [earlier]))).toBe(true);
    });

    it('frees a clip id removed earlier in the same batch', () => {
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [ClipDummy.create({ id: 'clip-reused', trackId: 'track-live' })],
            }),
        ]);
        const remove: Extract<AppAction, { type: 'removeClip' }> = {
            type: 'removeClip',
            payload: { clipId: 'clip-reused' },
        };
        const current = clipAction('clip-reused');
        expect(hasProjectEntityIdCollision('clip-reused', contextFor(current, [remove]))).toBe(false);
    });

    it('frees a track id removed earlier in the same batch', () => {
        seed([TrackDummy.create({ id: 'track-reused', kind: 'audio' })]);
        const remove: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-reused' },
        };
        const current: Extract<AppAction, { type: 'addTrack' }> = {
            type: 'addTrack',
            payload: { id: 'track-reused', name: 'Recreated', kind: 'audio' },
        };
        expect(hasProjectEntityIdCollision('track-reused', contextFor(current, [remove]))).toBe(false);
    });

    it('allows a restore after its removal in the same batch', () => {
        const restored = TrackDummy.create({
            id: 'track-restored',
            kind: 'audio',
            clips: [ClipDummy.create({ id: 'clip-restored', trackId: 'track-restored' })],
        });
        seed([TrackDummy.create({ id: 'track-restored', kind: 'audio' })]);
        const remove: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-restored' },
        };
        const action = restoreTrackAction(restored);
        expect(hasProjectEntityIdCollision('clip-restored', contextFor(action, [remove]))).toBe(false);
    });

    it('sees ids carried by a restore snapshot introduced earlier in the batch', () => {
        const restored = TrackDummy.create({
            id: 'track-restored',
            kind: 'audio',
            devices: [{ id: 'device-restored', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
        });
        const earlier = restoreTrackAction(restored);
        const current = clipAction('clip-other');
        expect(hasProjectEntityIdCollision('device-restored', contextFor(current, [earlier]))).toBe(true);
    });

    it('sees ids carried by a restoreTracks snapshot introduced earlier in the batch', () => {
        const restored = TrackDummy.create({
            id: 'track-restored',
            kind: 'audio',
            clips: [ClipDummy.create({ id: 'clip-restored', trackId: 'track-restored' })],
        });
        const payload = restoreTrackAction(restored).payload;
        const earlier: Extract<AppAction, { type: 'restoreTracks' }> = {
            type: 'restoreTracks',
            payload: { restores: [payload] },
        };
        const current = clipAction('clip-other');
        expect(hasProjectEntityIdCollision('clip-restored', contextFor(current, [earlier]))).toBe(true);
    });

    it("does not treat the active alternative's stored clip snapshot as a holder", () => {
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [],
                activeAlternativeId: 'alt-live',
                alternatives: [
                    {
                        id: 'alt-live',
                        name: 'Active',
                        clips: [ClipDummy.create({ id: 'stale-clip', trackId: 'track-live' })],
                    },
                ],
            }),
        ]);

        expect(hasProjectEntityIdCollision('stale-clip')).toBe(false);
    });

    it('hasAnyProjectEntityIdCollision refuses ids repeated in one candidate list', () => {
        seed([]);
        expect(hasAnyProjectEntityIdCollision(['id-a', 'id-b'])).toBe(false);
        expect(hasAnyProjectEntityIdCollision(['id-a', 'id-a'])).toBe(true);
    });

    it('frees an alternative id deleted earlier in the same batch', () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const created: Extract<AppAction, { type: 'createTrackAlternative' }> = {
            type: 'createTrackAlternative',
            payload: {
                trackId: 'track-live',
                name: 'Alternative',
                duplicateActive: false,
                alternativeId: 'alt-reused',
            },
        };
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-reused' },
        };
        const current = clipAction('alt-reused');

        expect(hasProjectEntityIdCollision('alt-reused', contextFor(current, [created, removed]))).toBe(false);
    });

    it("frees the active alternative's replacement clips when a later prefix deletes it", () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const activeClip = ClipDummy.create({ id: 'clip-active-restored', trackId: 'track-live' });
        const inactiveClip = ClipDummy.create({ id: 'clip-inactive-restored', trackId: 'track-live' });
        const restore = restoreAlternativeStateAction('track-live', {
            alternatives: [
                { id: 'alt-active', name: 'Active', clips: [] },
                { id: 'alt-inactive', name: 'Inactive', clips: [inactiveClip] },
            ],
            activeAlternativeId: 'alt-active',
            clips: [activeClip],
        });
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-active' },
        };
        const current = clipAction(activeClip.id);

        expect(hasProjectEntityIdCollision(activeClip.id, contextFor(current, [restore]))).toBe(true);
        expect(hasProjectEntityIdCollision(activeClip.id, contextFor(current, [restore, removed]))).toBe(false);
    });

    it('sees a clip id held by a replacement inactive alternative earlier in the batch', () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const inactiveClip = ClipDummy.create({ id: 'clip-inactive-restored', trackId: 'track-live' });
        const restore = restoreAlternativeStateAction('track-live', {
            alternatives: [
                { id: 'alt-active', name: 'Active', clips: [] },
                { id: 'alt-inactive', name: 'Inactive', clips: [inactiveClip] },
            ],
            activeAlternativeId: 'alt-active',
            clips: [],
        });
        const current = clipAction(inactiveClip.id);

        expect(hasProjectEntityIdCollision(inactiveClip.id, contextFor(current, [restore]))).toBe(true);
    });

    it("does not introduce the restored active alternative's stale stored clips", () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const staleClip = ClipDummy.create({ id: 'clip-active-stale', trackId: 'track-live' });
        const restore = restoreAlternativeStateAction('track-live', {
            alternatives: [
                { id: 'alt-active', name: 'Active', clips: [staleClip] },
                { id: 'alt-inactive', name: 'Inactive', clips: [] },
            ],
            activeAlternativeId: 'alt-active',
            clips: [],
        });
        const current = clipAction(staleClip.id);
        const context = contextFor(current, [restore]);

        expect(hasProjectEntityIdCollision(staleClip.id, context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
    });

    it('keeps an id another prefix action introduced when the restored active alternative is deleted', () => {
        seed([TrackDummy.create({ id: 'track-live', kind: 'audio' })]);
        const staleClip = ClipDummy.create({ id: 'clip-shared-stale', trackId: 'track-live' });
        const earlier = clipAction(staleClip.id);
        const restore = restoreAlternativeStateAction('track-live', {
            alternatives: [{ id: 'alt-active', name: 'Active', clips: [staleClip] }],
            activeAlternativeId: 'alt-active',
            clips: [],
        });
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-active' },
        };
        const current = clipAction('clip-other');

        expect(hasProjectEntityIdCollision(staleClip.id, contextFor(current, [earlier, restore, removed]))).toBe(true);
    });
});
