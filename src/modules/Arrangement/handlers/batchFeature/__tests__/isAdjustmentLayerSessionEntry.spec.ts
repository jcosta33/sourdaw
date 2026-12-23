import { describe, expect, it } from 'vitest';

import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type AdjustmentLayerSnapshot } from '../../../events/arrangementClipSnapshots';
import { DEFAULT_REGION_FADE_BEATS } from '../../../useCases/adjustmentLayer/addAdjustmentRegion';
import {
    isAddAdjustmentRegionSessionEntry,
    isRemoveAdjustmentRegionPayload,
    isRestoreAdjustmentLayerMutationPayload,
} from '../isAdjustmentLayerSessionEntry';

function makeLayer(overrides: Partial<AdjustmentLayerSnapshot> = {}): AdjustmentLayerSnapshot {
    return {
        id: 'layer-1',
        name: 'EQ',
        effectType: 'eq',
        parameters: [{ name: 'Low Gain', value: 0, min: -12, max: 12, unit: 'dB' }],
        affectedTrackIds: ['track-a'],
        insertionIndex: 0,
        regions: [],
        enabled: true,
        mix: 0.5,
        color: '#fff',
        ...overrides,
    };
}

function makeRegion(id = 'region-1', startBeat = 4, endBeat = 8) {
    return {
        id,
        startBeat,
        endBeat,
        blend: 1,
        fadeInBeats: DEFAULT_REGION_FADE_BEATS,
        fadeOutBeats: DEFAULT_REGION_FADE_BEATS,
    };
}

describe('isRestoreAdjustmentLayerMutationPayload', () => {
    it('accepts valid snapshots, JSON fingerprint, and freeze transitions', () => {
        const before = [makeLayer()];
        const after = [makeLayer({ regions: [makeRegion()] })];
        expect(
            isRestoreAdjustmentLayerMutationPayload({
                layers: before,
                expectedLayersFingerprint: JSON.stringify(after),
                freezeTransitions: [
                    { trackId: 'track-a', previousStatus: 'frozen', expectedSourceSignature: 'sig||v1' },
                ],
            })
        ).toBe(true);
    });

    it('rejects malformed fingerprints, invalid parameters, duplicate regions, and bad freeze transitions', () => {
        const after = [makeLayer({ regions: [makeRegion()] })];
        expect(
            isRestoreAdjustmentLayerMutationPayload({
                layers: [makeLayer()],
                expectedLayersFingerprint: 'not-json',
                freezeTransitions: [],
            })
        ).toBe(false);
        expect(
            isRestoreAdjustmentLayerMutationPayload({
                layers: [makeLayer({ parameters: [{ name: 'Gain', value: 20, min: -12, max: 12, unit: 'dB' }] })],
                expectedLayersFingerprint: JSON.stringify(after),
                freezeTransitions: [],
            })
        ).toBe(false);
        expect(
            isRestoreAdjustmentLayerMutationPayload({
                layers: [makeLayer({ regions: [makeRegion('dup'), makeRegion('dup')] })],
                expectedLayersFingerprint: JSON.stringify(after),
                freezeTransitions: [],
            })
        ).toBe(false);
        expect(
            isRestoreAdjustmentLayerMutationPayload({
                layers: [makeLayer()],
                expectedLayersFingerprint: JSON.stringify(after),
                freezeTransitions: [
                    { trackId: 'track-a', previousStatus: 'frozen', expectedSourceSignature: 'no-sep' },
                ],
            })
        ).toBe(false);
    });
});

describe('isRemoveAdjustmentRegionPayload', () => {
    it('accepts matching regionId and expectedRegion with optional expectedTracks', () => {
        const region = makeRegion();
        expect(
            isRemoveAdjustmentRegionPayload({ layerId: 'layer-1', regionId: region.id, expectedRegion: region })
        ).toBe(true);
        expect(
            isRemoveAdjustmentRegionPayload({
                layerId: 'layer-1',
                regionId: region.id,
                expectedRegion: region,
                expectedTracks: [{ trackId: 'track-a', trackName: 'Kick', frozen: false }],
            })
        ).toBe(true);
    });

    it('rejects mismatched regionId, extra keys, and duplicate expectedTracks, and accepts undefined expectedTracks', () => {
        const region = makeRegion();
        expect(
            isRemoveAdjustmentRegionPayload({
                layerId: 'layer-1',
                regionId: region.id,
                expectedRegion: region,
                expectedTracks: undefined,
            })
        ).toBe(true);
        expect(
            isRemoveAdjustmentRegionPayload({
                layerId: 'layer-1',
                regionId: region.id,
                expectedRegion: region,
                extra: undefined,
            })
        ).toBe(false);
        expect(isRemoveAdjustmentRegionPayload({ layerId: 'layer-1', regionId: 'other', expectedRegion: region })).toBe(
            false
        );
        expect(
            isRemoveAdjustmentRegionPayload({
                layerId: 'layer-1',
                regionId: region.id,
                expectedRegion: region,
                extra: true,
            })
        ).toBe(false);
        expect(
            isRemoveAdjustmentRegionPayload({
                layerId: 'layer-1',
                regionId: region.id,
                expectedRegion: region,
                expectedTracks: [
                    { trackId: 'track-a', trackName: 'Kick', frozen: false },
                    { trackId: 'track-a', trackName: 'Kick', frozen: true },
                ],
            })
        ).toBe(false);
    });
});

describe('isAddAdjustmentRegionSessionEntry', () => {
    it('validates the manual freeze-staleness branch including sorted insertion and freeze scope', () => {
        const earlier = makeRegion('region-0', 8, 12);
        const added = makeRegion('region-new', 4, 6);
        const before = [makeLayer({ regions: [earlier] })];
        const after = [makeLayer({ regions: [added, earlier] })];

        const validEntry: HandlerSessionActionEntry = {
            action: {
                type: 'addAdjustmentRegion',
                payload: { layerId: 'layer-1', regionId: 'region-new', startBeat: 4, endBeat: 6 },
            },
            inverseAction: {
                type: 'restoreAdjustmentLayerMutation',
                payload: {
                    layers: before,
                    expectedLayersFingerprint: JSON.stringify(after),
                    freezeTransitions: [
                        { trackId: 'track-a', previousStatus: 'frozen', expectedSourceSignature: 'hash||1' },
                    ],
                },
            },
        };
        expect(isAddAdjustmentRegionSessionEntry(validEntry)).toBe(true);

        const outOfScopeFreeze: HandlerSessionActionEntry = {
            ...validEntry,
            inverseAction: {
                type: 'restoreAdjustmentLayerMutation',
                payload: {
                    layers: before,
                    expectedLayersFingerprint: JSON.stringify(after),
                    freezeTransitions: [
                        { trackId: 'track-b', previousStatus: 'frozen', expectedSourceSignature: 'hash||1' },
                    ],
                },
            },
        };
        expect(isAddAdjustmentRegionSessionEntry(outOfScopeFreeze)).toBe(false);

        const disabledWithFreeze: HandlerSessionActionEntry = {
            ...validEntry,
            inverseAction: {
                type: 'restoreAdjustmentLayerMutation',
                payload: {
                    layers: [makeLayer({ enabled: false, regions: [earlier] })],
                    expectedLayersFingerprint: JSON.stringify([
                        makeLayer({ enabled: false, regions: [added, earlier] }),
                    ]),
                    freezeTransitions: [
                        { trackId: 'track-a', previousStatus: 'frozen', expectedSourceSignature: 'hash||1' },
                    ],
                },
            },
        };
        expect(isAddAdjustmentRegionSessionEntry(disabledWithFreeze)).toBe(false);

        expect(
            isAddAdjustmentRegionSessionEntry({
                ...validEntry,
                action: {
                    type: 'addAdjustmentRegion',
                    payload: {
                        layerId: 'layer-1',
                        regionId: 'region-new',
                        startBeat: 4,
                        endBeat: 6,
                        expectedLayer: undefined,
                    },
                },
            })
        ).toBe(true);

        const unsortedFingerprint: HandlerSessionActionEntry = {
            ...validEntry,
            inverseAction: {
                type: 'restoreAdjustmentLayerMutation',
                payload: {
                    layers: before,
                    expectedLayersFingerprint: JSON.stringify([makeLayer({ regions: [earlier, added] })]),
                    freezeTransitions: [
                        { trackId: 'track-a', previousStatus: 'frozen', expectedSourceSignature: 'hash||1' },
                    ],
                },
            },
        };
        expect(isAddAdjustmentRegionSessionEntry(unsortedFingerprint)).toBe(false);

        const guardedMetaWithoutExpectedLayer: HandlerSessionActionEntry = {
            ...validEntry,
            action: {
                type: 'addAdjustmentRegion',
                payload: {
                    layerId: 'layer-1',
                    regionId: 'region-new',
                    startBeat: 4,
                    endBeat: 6,
                    sourceRegionId: 'src-1',
                },
            },
        };
        expect(isAddAdjustmentRegionSessionEntry(guardedMetaWithoutExpectedLayer)).toBe(false);
    });

    it('validates the guarded removeAdjustmentRegion branch and rejects mismatched tracks or redo', () => {
        const expectedLayer = makeLayer();
        const expectedTracks = [{ trackId: 'track-a', trackName: 'Kick', frozen: false }];
        const region = makeRegion('region-guarded', 2, 6);
        const valid: HandlerSessionActionEntry = {
            action: {
                type: 'addAdjustmentRegion',
                payload: {
                    layerId: 'layer-1',
                    regionId: region.id,
                    startBeat: 2,
                    endBeat: 6,
                    expectedLayer,
                    expectedTracks,
                },
            },
            inverseAction: {
                type: 'removeAdjustmentRegion',
                payload: {
                    layerId: 'layer-1',
                    regionId: region.id,
                    expectedRegion: region,
                    expectedTracks,
                },
            },
        };
        expect(isAddAdjustmentRegionSessionEntry(valid)).toBe(true);

        expect(isAddAdjustmentRegionSessionEntry({ ...valid, redoAction: { type: 'clearSolos' } })).toBe(false);
        expect(
            isAddAdjustmentRegionSessionEntry({
                ...valid,
                inverseAction: {
                    type: 'removeAdjustmentRegion',
                    payload: { layerId: 'layer-1', regionId: region.id, expectedRegion: region },
                },
            })
        ).toBe(false);

        expect(
            isAddAdjustmentRegionSessionEntry({
                action: {
                    type: 'addAdjustmentRegion',
                    payload: {
                        layerId: 'layer-1',
                        regionId: region.id,
                        startBeat: 2,
                        endBeat: 6,
                        expectedLayer,
                        expectedTracks: undefined,
                    },
                },
                inverseAction: {
                    type: 'removeAdjustmentRegion',
                    payload: {
                        layerId: 'layer-1',
                        regionId: region.id,
                        expectedRegion: region,
                        expectedTracks: undefined,
                    },
                },
            })
        ).toBe(true);

        expect(
            isAddAdjustmentRegionSessionEntry({
                ...valid,
                inverseAction: {
                    type: 'removeAdjustmentRegion',
                    payload: {
                        layerId: 'layer-1',
                        regionId: region.id,
                        expectedRegion: region,
                        expectedTracks: [{ trackId: 'track-a', trackName: 'Kick', frozen: true }],
                    },
                },
            })
        ).toBe(false);

        expect(
            isAddAdjustmentRegionSessionEntry({
                ...valid,
                inverseAction: {
                    type: 'removeAdjustmentRegion',
                    payload: {
                        layerId: 'layer-1',
                        regionId: region.id,
                        expectedRegion: { ...region, endBeat: 7 },
                        expectedTracks,
                    },
                },
            })
        ).toBe(false);

        expect(
            isAddAdjustmentRegionSessionEntry({
                ...valid,
                action: {
                    type: 'addAdjustmentRegion',
                    payload: {
                        layerId: 'layer-1',
                        regionId: region.id,
                        startBeat: 2,
                        endBeat: 6,
                        expectedLayer: makeLayer({ id: 'other-layer' }),
                        expectedTracks,
                    },
                },
            })
        ).toBe(false);

        expect(
            isAddAdjustmentRegionSessionEntry({
                ...valid,
                action: {
                    type: 'addAdjustmentRegion',
                    payload: {
                        layerId: 'layer-1',
                        regionId: region.id,
                        startBeat: 2,
                        endBeat: 6,
                        expectedLayer: makeLayer({ regions: [region] }),
                        expectedTracks,
                    },
                },
            })
        ).toBe(false);
    });
});
