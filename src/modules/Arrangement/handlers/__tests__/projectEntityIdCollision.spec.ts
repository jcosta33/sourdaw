import { beforeEach, describe, expect, it } from 'vitest';

import { type MidiClipDataActionSnapshot } from '#/modules/MIDI/events';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { type ClipGlueActionSnapshot } from '../../events/arrangementClipAppActions';
import { type ClipSplitActionSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type TrackClipStateSnapshot } from '../../events/arrangementTrackSnapshots';
import { defaultTrackState, trackStore, type Track } from '../../stores/trackStore';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';
import { handleAddClip } from '../clip/handleAddClip';
import { hasAnyProjectEntityIdCollision, hasProjectEntityIdCollision } from '../projectEntityIdCollision';

function contextFor(action: AppAction, prefix: readonly AppAction[] = []) {
    return { actions: [...prefix, action], actionIndex: prefix.length };
}

function alternativeStateSnapshot(id: string, clips: Track['clips']) {
    return { id, clips };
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

const emptySplitMidi: MidiClipDataActionSnapshot = {
    notes: { present: false, value: [] },
    controlChanges: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
};

function glueSnapshot(trackId: string, clips: Track['clips']): ClipGlueActionSnapshot {
    return {
        trackId,
        clips,
        clipOrder: clips.map((clip) => clip.id),
        midi: { clips: [], migratedAbsoluteNoteClipIds: { present: false, value: [] } },
        clipSatellites: [],
        clipAutomationLanes: [],
    };
}

function splitSnapshot(
    trackId: string,
    leftClip: Track['clips'][number],
    rightClip: Track['clips'][number] | null
): ClipSplitActionSnapshot {
    return {
        trackId,
        leftClip,
        rightClip,
        rightClipIndex: 1,
        sourceMidi: emptySplitMidi,
        rightMidi: emptySplitMidi,
    };
}

function trackClipStateSnapshot(track: Track): TrackClipStateSnapshot {
    return {
        trackId: track.id,
        clips: track.clips,
        trackFields: {
            kind: track.kind,
            devices: track.devices,
            frozen: track.frozen,
            freezeState: track.freezeState,
            activeAlternativeId: track.activeAlternativeId,
            alternatives: track.alternatives,
        },
        midiNotesByClipId: {},
        midiCcByClipId: {},
        midiPitchBendByClipId: {},
        clipSatellites: [],
        clipAutomationLanes: [],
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

    it('frees a discarded duplicated clip id earlier in the same batch', () => {
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [ClipDummy.create({ id: 'clip-reused', trackId: 'track-live' })],
            }),
        ]);
        const discard: Extract<AppAction, { type: 'discardDuplicatedClip' }> = {
            type: 'discardDuplicatedClip',
            payload: { clipId: 'clip-reused' },
        };
        const current = clipAction('clip-reused');
        expect(hasProjectEntityIdCollision('clip-reused', contextFor(current, [discard]))).toBe(false);
    });

    it('frees a discarded drawn clip id earlier in the same batch', () => {
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [ClipDummy.create({ id: 'clip-reused', trackId: 'track-live' })],
            }),
        ]);
        const discard: Extract<AppAction, { type: 'discardDrawnClip' }> = {
            type: 'discardDrawnClip',
            payload: { clipId: 'clip-reused', trackId: 'track-live', ripplePlan: null },
        };
        const current = clipAction('clip-reused');
        expect(hasProjectEntityIdCollision('clip-reused', contextFor(current, [discard]))).toBe(false);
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

    it('frees a deleted live inactive alternative and its stored clips for a later creator', () => {
        const activeClip = ClipDummy.create({ id: 'clip-live-active', trackId: 'track-live' });
        const inactiveClip = ClipDummy.create({ id: 'clip-live-inactive', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [activeClip],
                activeAlternativeId: 'alt-live-active',
                alternatives: [
                    { id: 'alt-live-active', name: 'Active', clips: [activeClip] },
                    { id: 'alt-live-inactive', name: 'Inactive', clips: [inactiveClip] },
                ],
            }),
        ]);
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-live-inactive' },
        };
        const reuseAlternative = clipAction('alt-live-inactive');
        const alternativeContext = contextFor(reuseAlternative, [removed]);
        const reuseClip = clipAction('clip-live-inactive');
        const clipContext = contextFor(reuseClip, [removed]);

        expect(hasProjectEntityIdCollision('alt-live-inactive', alternativeContext)).toBe(false);
        expect(handleAddClip.validate?.(reuseAlternative, alternativeContext)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-live-inactive', clipContext)).toBe(false);
        expect(handleAddClip.validate?.(reuseClip, clipContext)).toBe(true);
        expect(hasProjectEntityIdCollision('alt-live-active', alternativeContext)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-live-active', clipContext)).toBe(true);
    });

    it('keeps a freed id reusable after another track holds and removes it in the same batch', () => {
        const freedClip = ClipDummy.create({ id: 'clip-reheld', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                activeAlternativeId: 'alt-live-active',
                alternatives: [
                    { id: 'alt-live-active', name: 'Active', clips: [] },
                    { id: 'alt-live-inactive', name: 'Inactive', clips: [freedClip] },
                ],
            }),
            TrackDummy.create({ id: 'track-b', kind: 'audio' }),
        ]);
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-live-inactive' },
        };
        const reheld: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 'track-b', deviceType: 'builtin-eq', deviceId: 'clip-reheld' },
        };
        const releaseReheld: Extract<AppAction, { type: 'removeDevice' }> = {
            type: 'removeDevice',
            payload: { deviceId: 'clip-reheld' },
        };
        const current = clipAction('clip-reheld');
        const context = contextFor(current, [removed, reheld, releaseReheld]);

        expect(hasProjectEntityIdCollision('clip-reheld', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
    });

    it('keeps a restored replacement clip held when a later deleteTrackAlternative removes a live alternative', () => {
        const oldActiveClip = ClipDummy.create({ id: 'clip-a1', trackId: 'track-live' });
        const restoredActiveClip = ClipDummy.create({ id: 'clip-c1', trackId: 'track-live' });
        const replacementTargetClip = ClipDummy.create({ id: 'clip-c2', trackId: 'track-live' });
        const live = TrackDummy.create({
            id: 'track-live',
            kind: 'audio',
            clips: [oldActiveClip],
            activeAlternativeId: 'alt-a',
            alternatives: [
                { id: 'alt-a', name: 'Active A', clips: [oldActiveClip] },
                { id: 'alt-c', name: 'Alt C', clips: [restoredActiveClip] },
            ],
        });
        const replacement = TrackDummy.create({
            id: 'track-live',
            kind: 'audio',
            clips: [restoredActiveClip],
            activeAlternativeId: 'alt-x',
            alternatives: [
                { id: 'alt-x', name: 'Active X', clips: [restoredActiveClip] },
                { id: 'alt-c', name: 'Alt C', clips: [replacementTargetClip] },
            ],
        });
        seed([live]);
        const restore: Extract<AppAction, { type: 'restoreTrackClipStates' }> = {
            type: 'restoreTrackClipStates',
            payload: {
                expected: [trackClipStateSnapshot(live)],
                replacement: [trackClipStateSnapshot(replacement)],
            },
        };
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-c' },
        };
        const current = clipAction('clip-c1');
        const context = contextFor(current, [restore, removed]);

        expect(hasProjectEntityIdCollision('clip-c1', context)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-c2', context)).toBe(false);
        expect(hasProjectEntityIdCollision('alt-c', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(false);
        expect(handleAddClip.execute(current)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(['clip-a1']);
        expect(
            trackStore.value?.tracks[0]?.alternatives
                .find((alternative) => alternative.id === 'alt-c')
                ?.clips.map((clip) => clip.id)
        ).toEqual(['clip-c1']);
    });

    it('keeps a clip added after switchTrackAlternative held when a later delete removes the old active alternative', () => {
        const oldActiveClip = ClipDummy.create({ id: 'clip-a1', trackId: 'track-live' });
        const targetClip = ClipDummy.create({ id: 'clip-b1', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [oldActiveClip],
                activeAlternativeId: 'alt-a',
                alternatives: [
                    { id: 'alt-a', name: 'Active A', clips: [oldActiveClip] },
                    { id: 'alt-b', name: 'Target B', clips: [targetClip] },
                ],
            }),
        ]);
        const switched: Extract<AppAction, { type: 'switchTrackAlternative' }> = {
            type: 'switchTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-b' },
        };
        const added = clipAction('clip-new');
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-a' },
        };
        const current = clipAction('clip-new');
        const context = contextFor(current, [switched, added, removed]);

        expect(hasProjectEntityIdCollision('clip-new', context)).toBe(true);
        expect(handleAddClip.validate?.(current, context)).toBe(false);
        expect(hasProjectEntityIdCollision('clip-b1', context)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-a1', context)).toBe(false);
    });

    it.each([false, true])(
        'keeps a clip added after createTrackAlternative(%s) held when a later delete removes the old active alternative',
        (duplicateActive) => {
            const oldActiveClip = ClipDummy.create({ id: 'clip-a1', trackId: 'track-live' });
            const otherClip = ClipDummy.create({ id: 'clip-b1', trackId: 'track-live' });
            seed([
                TrackDummy.create({
                    id: 'track-live',
                    kind: 'audio',
                    clips: [oldActiveClip],
                    activeAlternativeId: 'alt-a',
                    alternatives: [
                        { id: 'alt-a', name: 'Active A', clips: [oldActiveClip] },
                        { id: 'alt-b', name: 'Other B', clips: [otherClip] },
                    ],
                }),
            ]);
            const created: Extract<AppAction, { type: 'createTrackAlternative' }> = {
                type: 'createTrackAlternative',
                payload: {
                    trackId: 'track-live',
                    name: 'New alternative',
                    duplicateActive,
                    alternativeId: 'alt-x',
                },
            };
            const added = clipAction('clip-new');
            const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
                type: 'deleteTrackAlternative',
                payload: { trackId: 'track-live', alternativeId: 'alt-a' },
            };
            const current = clipAction('clip-new');
            const context = contextFor(current, [created, added, removed]);

            expect(hasProjectEntityIdCollision('clip-new', context)).toBe(true);
            expect(handleAddClip.validate?.(current, context)).toBe(false);
            expect(hasProjectEntityIdCollision('clip-b1', context)).toBe(true);
            expect(hasProjectEntityIdCollision('clip-a1', context)).toBe(false);
        }
    );

    it('frees a duplicated clip when its active alternative is later deleted', () => {
        const sourceClip = ClipDummy.create({ id: 'clip-source', trackId: 'track-live' });
        const otherClip = ClipDummy.create({ id: 'clip-b1', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [sourceClip],
                activeAlternativeId: 'alt-a',
                alternatives: [
                    { id: 'alt-a', name: 'Active A', clips: [sourceClip] },
                    { id: 'alt-b', name: 'Other B', clips: [otherClip] },
                ],
            }),
        ]);
        const duplicate: Extract<AppAction, { type: 'duplicateClip' }> = {
            type: 'duplicateClip',
            payload: { clipId: 'clip-source', targetClipId: 'clip-dup' },
        };
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-a' },
        };
        const current = clipAction('clip-dup');
        const context = contextFor(current, [duplicate, removed]);

        expect(hasProjectEntityIdCollision('clip-dup', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-source', context)).toBe(false);
        expect(hasProjectEntityIdCollision('clip-b1', context)).toBe(true);
    });

    it('frees a split right clip when its active alternative is later deleted', () => {
        const sourceClip = ClipDummy.create({ id: 'clip-source', trackId: 'track-live' });
        const otherClip = ClipDummy.create({ id: 'clip-b1', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [sourceClip],
                activeAlternativeId: 'alt-a',
                alternatives: [
                    { id: 'alt-a', name: 'Active A', clips: [sourceClip] },
                    { id: 'alt-b', name: 'Other B', clips: [otherClip] },
                ],
            }),
        ]);
        const split: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'clip-source', beat: 2, rightClipId: 'clip-right' },
        };
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-a' },
        };
        const current = clipAction('clip-right');
        const context = contextFor(current, [split, removed]);

        expect(hasProjectEntityIdCollision('clip-right', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-source', context)).toBe(false);
        expect(hasProjectEntityIdCollision('clip-b1', context)).toBe(true);
    });

    it('frees a duplicated clip id when its source track is removed earlier in the batch', () => {
        const sourceClip = ClipDummy.create({ id: 'clip-source', trackId: 'track-live' });
        seed([
            TrackDummy.create({ id: 'track-live', kind: 'audio', clips: [sourceClip] }),
            TrackDummy.create({ id: 'track-target', kind: 'audio' }),
        ]);
        const duplicate: Extract<AppAction, { type: 'duplicateClip' }> = {
            type: 'duplicateClip',
            payload: { clipId: 'clip-source', targetClipId: 'clip-copy' },
        };
        const remove: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-live' },
        };
        const current: Extract<AppAction, { type: 'addClip' }> = {
            type: 'addClip',
            payload: {
                id: 'clip-copy',
                trackId: 'track-target',
                startBeat: 0,
                endBeat: 4,
                name: 'Copy',
                type: 'audio',
            },
        };
        const context = contextFor(current, [duplicate, remove]);

        expect(hasProjectEntityIdCollision('clip-copy', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
    });

    it('frees a duplicate-to-next-bar clip id when its source track is removed earlier in the batch', () => {
        const sourceClip = ClipDummy.create({ id: 'clip-source', trackId: 'track-live' });
        seed([
            TrackDummy.create({ id: 'track-live', kind: 'audio', clips: [sourceClip] }),
            TrackDummy.create({ id: 'track-target', kind: 'audio' }),
        ]);
        const duplicate: Extract<AppAction, { type: 'duplicateClipToNextBar' }> = {
            type: 'duplicateClipToNextBar',
            payload: { clipId: 'clip-source', targetClipId: 'clip-copy-next' },
        };
        const remove: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-live' },
        };
        const current: Extract<AppAction, { type: 'addClip' }> = {
            type: 'addClip',
            payload: {
                id: 'clip-copy-next',
                trackId: 'track-target',
                startBeat: 0,
                endBeat: 4,
                name: 'Copy next',
                type: 'audio',
            },
        };
        const context = contextFor(current, [duplicate, remove]);

        expect(hasProjectEntityIdCollision('clip-copy-next', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
    });

    it('frees a split right clip id when its source track is removed earlier in the batch', () => {
        const sourceClip = ClipDummy.create({ id: 'clip-source', trackId: 'track-live' });
        seed([
            TrackDummy.create({ id: 'track-live', kind: 'audio', clips: [sourceClip] }),
            TrackDummy.create({ id: 'track-target', kind: 'audio' }),
        ]);
        const split: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'clip-source', beat: 2, rightClipId: 'clip-right' },
        };
        const remove: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-live' },
        };
        const current: Extract<AppAction, { type: 'addClip' }> = {
            type: 'addClip',
            payload: {
                id: 'clip-right',
                trackId: 'track-target',
                startBeat: 0,
                endBeat: 4,
                name: 'Right',
                type: 'audio',
            },
        };
        const context = contextFor(current, [split, remove]);

        expect(hasProjectEntityIdCollision('clip-right', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
    });

    it('frees a glued clip id when its track is removed earlier in the batch', () => {
        const sourceA = ClipDummy.create({ id: 'clip-glue-a', trackId: 'track-live' });
        const sourceB = ClipDummy.create({ id: 'clip-glue-b', trackId: 'track-live' });
        const glued = ClipDummy.create({ id: 'clip-glued', trackId: 'track-live' });
        seed([
            TrackDummy.create({ id: 'track-live', kind: 'midi', clips: [sourceA, sourceB] }),
            TrackDummy.create({ id: 'track-target', kind: 'audio' }),
        ]);
        const glue: Extract<AppAction, { type: 'glueClips' }> = {
            type: 'glueClips',
            payload: {
                clipIds: ['clip-glue-a', 'clip-glue-b'],
                targetClipId: 'clip-glued',
                expected: glueSnapshot('track-live', [sourceA, sourceB]),
                replacement: glueSnapshot('track-live', [glued]),
            },
        };
        const remove: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-live' },
        };
        const current: Extract<AppAction, { type: 'addClip' }> = {
            type: 'addClip',
            payload: {
                id: 'clip-glued',
                trackId: 'track-target',
                startBeat: 0,
                endBeat: 4,
                name: 'Glued',
                type: 'audio',
            },
        };
        const context = contextFor(current, [glue, remove]);

        expect(hasProjectEntityIdCollision('clip-glued', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
    });

    it('frees a glued clip id without snapshot metadata when its shadow track is removed', () => {
        const sourceA = ClipDummy.create({ id: 'clip-glue-a', trackId: 'track-live' });
        const sourceB = ClipDummy.create({ id: 'clip-glue-b', trackId: 'track-live' });
        seed([
            TrackDummy.create({ id: 'track-live', kind: 'midi', clips: [sourceA, sourceB] }),
            TrackDummy.create({ id: 'track-target', kind: 'audio' }),
        ]);
        const glue: Extract<AppAction, { type: 'glueClips' }> = {
            type: 'glueClips',
            payload: { clipIds: ['clip-glue-a', 'clip-glue-b'], targetClipId: 'clip-glued' },
        };
        const remove: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-live' },
        };
        const current: Extract<AppAction, { type: 'addClip' }> = {
            type: 'addClip',
            payload: {
                id: 'clip-glued',
                trackId: 'track-target',
                startBeat: 0,
                endBeat: 4,
                name: 'Glued',
                type: 'audio',
            },
        };
        const context = contextFor(current, [glue, remove]);

        expect(hasProjectEntityIdCollision('clip-glued', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
    });

    it('forgets a removed clip before switching alternatives away and back', () => {
        const sourceClip = ClipDummy.create({ id: 'clip-source', trackId: 'track-live' });
        const removedClip = ClipDummy.create({ id: 'clip-removable', trackId: 'track-live' });
        const otherClip = ClipDummy.create({ id: 'clip-b1', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [sourceClip, removedClip],
                activeAlternativeId: 'alt-a',
                alternatives: [
                    { id: 'alt-a', name: 'Active A', clips: [sourceClip, removedClip] },
                    { id: 'alt-b', name: 'Other B', clips: [otherClip] },
                ],
            }),
        ]);
        const removed: Extract<AppAction, { type: 'removeClip' }> = {
            type: 'removeClip',
            payload: { clipId: 'clip-removable' },
        };
        const switchedAway: Extract<AppAction, { type: 'switchTrackAlternative' }> = {
            type: 'switchTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-b' },
        };
        const switchedBack: Extract<AppAction, { type: 'switchTrackAlternative' }> = {
            type: 'switchTrackAlternative',
            payload: { trackId: 'track-live', alternativeId: 'alt-a' },
        };
        const current = clipAction('clip-removable');
        const context = contextFor(current, [removed, switchedAway, switchedBack]);

        expect(hasProjectEntityIdCollision('clip-removable', context)).toBe(false);
        expect(handleAddClip.validate?.(current, context)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-source', context)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-b1', context)).toBe(true);
    });

    it('frees the deleted live active alternative and its clips while keeping its named fallback', () => {
        const firstClip = ClipDummy.create({ id: 'clip-live-first', trackId: 'track-live' });
        const activeClip = ClipDummy.create({ id: 'clip-live-active', trackId: 'track-live' });
        const staleClip = ClipDummy.create({ id: 'clip-live-active-stale', trackId: 'track-live' });
        const fallbackClip = ClipDummy.create({ id: 'clip-live-fallback', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [activeClip],
                activeAlternativeId: 'alt-live-active',
                alternatives: [
                    { id: 'alt-live-first', name: 'First', clips: [firstClip] },
                    { id: 'alt-live-active', name: 'Active', clips: [activeClip, staleClip] },
                    { id: 'alt-live-fallback', name: 'Fallback', clips: [fallbackClip] },
                ],
            }),
        ]);
        const removed: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: {
                trackId: 'track-live',
                alternativeId: 'alt-live-active',
                fallbackAlternativeId: 'alt-live-fallback',
            },
        };

        for (const freedId of ['alt-live-active', 'clip-live-active']) {
            const current = clipAction(freedId);
            const context = contextFor(current, [removed]);
            expect(hasProjectEntityIdCollision(freedId, context)).toBe(false);
            expect(handleAddClip.validate?.(current, context)).toBe(true);
        }
        for (const heldId of ['alt-live-fallback', 'clip-live-fallback', 'alt-live-first', 'clip-live-first']) {
            expect(hasProjectEntityIdCollision(heldId, contextFor(clipAction('clip-unused'), [removed]))).toBe(true);
        }
        expect(
            hasProjectEntityIdCollision('clip-live-active-stale', contextFor(clipAction('clip-unused'), [removed]))
        ).toBe(false);
    });

    it('frees clips replaced by glue and the glued clip removed by its restore', () => {
        const sourceA = ClipDummy.create({ id: 'clip-glue-a', trackId: 'track-live' });
        const sourceB = ClipDummy.create({ id: 'clip-glue-b', trackId: 'track-live' });
        const sibling = ClipDummy.create({ id: 'clip-glue-keep', trackId: 'track-live' });
        const glued = ClipDummy.create({ id: 'clip-glued', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'midi',
                clips: [sourceA, sourceB, sibling],
                activeAlternativeId: 'alt-live',
                alternatives: [{ id: 'alt-live', name: 'Active', clips: [sourceA, sourceB, sibling] }],
            }),
        ]);
        const glue: Extract<AppAction, { type: 'glueClips' }> = {
            type: 'glueClips',
            payload: {
                clipIds: ['clip-glue-a', 'clip-glue-b'],
                targetClipId: 'clip-glued',
                expected: glueSnapshot('track-live', [sourceA, sourceB]),
                replacement: glueSnapshot('track-live', [glued]),
            },
        };
        const glueContext = contextFor(clipAction('clip-glue-a'), [glue]);

        expect(hasProjectEntityIdCollision('clip-glue-a', glueContext)).toBe(false);
        expect(handleAddClip.validate?.(clipAction('clip-glue-a'), glueContext)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-glue-b', glueContext)).toBe(false);
        expect(hasProjectEntityIdCollision('clip-glued', glueContext)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-glue-keep', glueContext)).toBe(true);

        const restore: Extract<AppAction, { type: 'restoreClipGlueState' }> = {
            type: 'restoreClipGlueState',
            payload: {
                expected: glueSnapshot('track-live', [glued]),
                replacement: glueSnapshot('track-live', [sourceA, sourceB]),
            },
        };
        const restoreContext = contextFor(clipAction('clip-glued'), [restore]);

        expect(hasProjectEntityIdCollision('clip-glued', restoreContext)).toBe(false);
        expect(handleAddClip.validate?.(clipAction('clip-glued'), restoreContext)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-glue-a', restoreContext)).toBe(true);
    });

    it('frees ids removed by a restoreTrackAlternativeState replacement', () => {
        const oldActiveClip = ClipDummy.create({ id: 'clip-altstate-old-active', trackId: 'track-live' });
        const oldInactiveClip = ClipDummy.create({ id: 'clip-altstate-old-inactive', trackId: 'track-live' });
        const newActiveClip = ClipDummy.create({ id: 'clip-altstate-new-active', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [oldActiveClip],
                activeAlternativeId: 'alt-state-old-active',
                alternatives: [
                    { id: 'alt-state-old-active', name: 'Old Active', clips: [oldActiveClip] },
                    { id: 'alt-state-old-inactive', name: 'Old Inactive', clips: [oldInactiveClip] },
                ],
            }),
        ]);
        const restore: Extract<AppAction, { type: 'restoreTrackAlternativeState' }> = {
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 'track-live',
                expected: {
                    alternatives: [
                        alternativeStateSnapshot('alt-state-old-active', [oldActiveClip]),
                        alternativeStateSnapshot('alt-state-old-inactive', [oldInactiveClip]),
                    ],
                    activeAlternativeId: 'alt-state-old-active',
                    clips: [oldActiveClip],
                },
                replacement: {
                    alternatives: [alternativeStateSnapshot('alt-state-new-active', [newActiveClip])],
                    activeAlternativeId: 'alt-state-new-active',
                    clips: [newActiveClip],
                },
            },
        };
        const current = clipAction('clip-altstate-old-active');
        const context = contextFor(current, [restore]);

        for (const freedId of [
            'clip-altstate-old-active',
            'clip-altstate-old-inactive',
            'alt-state-old-active',
            'alt-state-old-inactive',
        ]) {
            expect(hasProjectEntityIdCollision(freedId, context)).toBe(false);
        }
        expect(handleAddClip.validate?.(current, context)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-altstate-new-active', context)).toBe(true);
        expect(hasProjectEntityIdCollision('alt-state-new-active', context)).toBe(true);
    });

    it('frees the split right clip on the undo leg and marks it held again on redo', () => {
        const leftClip = ClipDummy.create({ id: 'clip-split-left', trackId: 'track-live' });
        const rightClip = ClipDummy.create({ id: 'clip-split-right', trackId: 'track-live' });
        seed([
            TrackDummy.create({
                id: 'track-live',
                kind: 'audio',
                clips: [leftClip, rightClip],
                activeAlternativeId: 'alt-live',
                alternatives: [{ id: 'alt-live', name: 'Active', clips: [leftClip, rightClip] }],
            }),
        ]);
        const undo: Extract<AppAction, { type: 'restoreClipSplitState' }> = {
            type: 'restoreClipSplitState',
            payload: {
                clipId: leftClip.id,
                rightClipId: rightClip.id,
                expected: splitSnapshot('track-live', leftClip, rightClip),
                replacement: splitSnapshot('track-live', leftClip, null),
            },
        };
        const undoContext = contextFor(clipAction('clip-split-right'), [undo]);

        expect(hasProjectEntityIdCollision('clip-split-right', undoContext)).toBe(false);
        expect(handleAddClip.validate?.(clipAction('clip-split-right'), undoContext)).toBe(true);
        expect(hasProjectEntityIdCollision('clip-split-left', undoContext)).toBe(true);

        const redo: Extract<AppAction, { type: 'restoreClipSplitState' }> = {
            type: 'restoreClipSplitState',
            payload: {
                clipId: leftClip.id,
                rightClipId: rightClip.id,
                expected: splitSnapshot('track-live', leftClip, null),
                replacement: splitSnapshot('track-live', leftClip, rightClip),
            },
        };
        const redoContext = contextFor(clipAction('clip-split-right'), [redo]);

        expect(hasProjectEntityIdCollision('clip-split-right', redoContext)).toBe(true);
        expect(handleAddClip.validate?.(clipAction('clip-split-right'), redoContext)).toBe(false);
    });

    it('frees ids removed by a restored track clip state while ignoring the active alternative snapshot', () => {
        const oldClip = ClipDummy.create({ id: 'clip-state-old', trackId: 'track-live' });
        const oldDevice = {
            id: 'device-state-old',
            name: 'EQ',
            type: 'builtin-eq' as const,
            bypassed: false,
            parameterValues: {},
        };
        const keptDevice = {
            id: 'device-state-kept',
            name: 'EQ',
            type: 'builtin-eq' as const,
            bypassed: false,
            parameterValues: {},
        };
        const inactiveClip = ClipDummy.create({ id: 'clip-state-inactive', trackId: 'track-live' });
        const keptClip = ClipDummy.create({ id: 'clip-state-kept', trackId: 'track-live' });
        const keptAlternative = { id: 'alt-state-kept', name: 'Kept', clips: [keptClip] };
        const live = TrackDummy.create({
            id: 'track-live',
            kind: 'audio',
            clips: [oldClip],
            devices: [oldDevice, keptDevice],
            activeAlternativeId: 'alt-state-active',
            alternatives: [
                { id: 'alt-state-active', name: 'Active', clips: [oldClip] },
                { id: 'alt-state-inactive', name: 'Inactive', clips: [inactiveClip] },
                keptAlternative,
            ],
        });
        const newClip = ClipDummy.create({ id: 'clip-state-new', trackId: 'track-live' });
        const staleActiveClip = ClipDummy.create({ id: 'clip-state-active-stale', trackId: 'track-live' });
        const newInactiveClip = ClipDummy.create({
            id: 'clip-state-new-inactive',
            trackId: 'track-live',
        });
        const replacement = TrackDummy.create({
            id: 'track-live',
            kind: 'audio',
            clips: [newClip],
            devices: [keptDevice],
            activeAlternativeId: 'alt-state-new',
            alternatives: [
                { id: 'alt-state-new', name: 'New Active', clips: [newClip, staleActiveClip] },
                { id: 'alt-state-new-inactive', name: 'New Inactive', clips: [newInactiveClip] },
                keptAlternative,
            ],
        });
        seed([live]);
        const restore: Extract<AppAction, { type: 'restoreTrackClipStates' }> = {
            type: 'restoreTrackClipStates',
            payload: {
                expected: [trackClipStateSnapshot(live)],
                replacement: [trackClipStateSnapshot(replacement)],
            },
        };
        const current = clipAction('clip-state-old');
        const context = contextFor(current, [restore]);

        for (const freedId of [
            'clip-state-old',
            'device-state-old',
            'alt-state-active',
            'alt-state-inactive',
            'clip-state-inactive',
        ]) {
            expect(hasProjectEntityIdCollision(freedId, context)).toBe(false);
        }
        expect(handleAddClip.validate?.(current, context)).toBe(true);
        for (const heldId of ['clip-state-kept', 'device-state-kept', 'alt-state-kept', 'clip-state-new']) {
            expect(hasProjectEntityIdCollision(heldId, context)).toBe(true);
        }
        expect(hasProjectEntityIdCollision('clip-state-active-stale', context)).toBe(false);
        expect(hasProjectEntityIdCollision('clip-state-new-inactive', context)).toBe(true);
    });
});
