import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

const mocks = vi.hoisted(() => {
    const settledProjectId: { value: string | undefined } = {
        value: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
    };
    const markerStoreValue: { value: unknown } = { value: { markers: [], sections: [] } };
    const takeLaneStoreValue: { value: unknown } = { value: { lanes: [] } };
    const trackStoreValue: { value: unknown } = { value: { tracks: [], selectedTrackId: null } };
    const arrangementStoreValue: { value: unknown } = { value: { arrangements: [], activeArrangementId: 'active' } };
    const timeSignatureMapStoreValue: { value: unknown } = { value: { changes: [] } };
    const automationStoreValue: { value: unknown } = { value: { lanes: [] } };
    const midiStoreValue: { value: unknown } = { value: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} } };
    const transportStoreValue: { value: unknown } = { value: { tempo: 120 } };
    const tempoMapStoreValue: { value: unknown } = { value: { changes: [] } };
    const loopStationValue: { value: unknown } = { value: { slots: [] } };
    return {
        restoreTrackSnapshot: vi.fn<(snapshot: unknown) => void>(),
        restoreArrangementMetadataSnapshot: vi.fn<(input: { markers?: unknown; takeLanes?: unknown }) => void>(),
        restoreAutomationSnapshot: vi.fn<(snapshot: unknown) => void>(),
        setMidiStoreState: vi.fn<(snapshot: unknown) => void>(),
        restoreTransportSnapshot: vi.fn<(snapshot: unknown) => void>(),
        restoreTimelineMapSnapshot: vi.fn<(input: { tempoMap?: unknown; timeSignatureMap?: unknown }) => void>(),
        markerStoreValue,
        takeLaneStoreValue,
        trackStoreValue,
        arrangementStoreValue,
        timeSignatureMapStoreValue,
        automationStoreValue,
        midiStoreValue,
        transportStoreValue,
        tempoMapStoreValue,
        loopStationValue,
        sanitizeTrackSnapshot: vi.fn((value: unknown) => {
            if (typeof value !== 'object' || value === null) {
                return { tracks: [], selectedTrackId: null };
            }
            const tracks = (value as { tracks?: unknown }).tracks;
            return { tracks: Array.isArray(tracks) ? tracks : [], selectedTrackId: null };
        }),
        notifyUser: vi.fn(),
        logger: {
            error: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            debug: vi.fn(),
        },
        project: { value: { initialized: true, loading: false } },
        settledProjectId,
    };
});

vi.mock('#/modules/Arrangement/stores', () => ({
    markerStore: {
        get value() {
            return mocks.markerStoreValue.value;
        },
    },
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
    },
    trackStore: {
        get value() {
            return mocks.trackStoreValue.value;
        },
    },
    sanitizeTrackSnapshot: mocks.sanitizeTrackSnapshot,
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    restoreTrackSnapshot: mocks.restoreTrackSnapshot,
    restoreArrangementMetadataSnapshot: mocks.restoreArrangementMetadataSnapshot,
}));
vi.mock('#/modules/Automation/useCases', () => ({
    restoreAutomationSnapshot: mocks.restoreAutomationSnapshot,
}));
vi.mock('#/modules/Automation/stores', () => ({
    automationStore: {
        get value() {
            return mocks.automationStoreValue.value;
        },
    },
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    setMidiStoreState: mocks.setMidiStoreState,
}));
vi.mock('#/modules/MIDI/stores', () => ({
    midiStore: {
        get value() {
            return mocks.midiStoreValue.value;
        },
    },
}));
vi.mock('#/modules/SessionLauncher/stores', () => ({
    committedLoopStationStore: {
        get value() {
            return mocks.loopStationValue.value;
        },
    },
}));
vi.mock('#/modules/Transport/stores', () => ({
    timeSignatureMapStore: {
        get value() {
            return mocks.timeSignatureMapStoreValue.value;
        },
    },
    transportStore: {
        get value() {
            return mocks.transportStoreValue.value;
        },
    },
    tempoMapStore: {
        get value() {
            return mocks.tempoMapStoreValue.value;
        },
    },
}));
vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    restoreTransportSnapshot: mocks.restoreTransportSnapshot,
    restoreTimelineMapSnapshot: mocks.restoreTimelineMapSnapshot,
}));
vi.mock('#/modules/Project/stores', () => ({
    arrangementStore: {
        get value() {
            return mocks.arrangementStoreValue.value;
        },
    },
    getSettledProjectId: () => mocks.settledProjectId.value,
    projectStore: {
        get value() {
            return mocks.project.value;
        },
    },
}));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: mocks.logger,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

const { restoreSnapshot } = await import('../snapshotHelpers/restoreSnapshot');
const { captureSnapshot } = await import('../snapshotHelpers/captureSnapshot');

const OWNER_PROJECT_ID = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';

function snapshot(payload: unknown, ownerProjectId = OWNER_PROJECT_ID) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return { ownerProjectId, data, size: data.length };
}

function makeLoop(trackId = 'track-a', id = 'loop-a'): CommittedLoopSlot {
    return {
        id,
        trackId,
        row: 0,
        column: 1,
        lengthBeats: 4,
        audioBufferId: `pcm-${id}`,
        layers: [
            {
                id: `pcm-${id}`,
                layerIndex: 0,
                recordedAt: '2026-12-10T12:00:00.000Z',
            },
        ],
        volume: 1,
        quantize: false,
    };
}

function audioTracks(...ids: string[]) {
    return {
        tracks: ids.map((id) => ({ id, kind: 'audio' })),
        selectedTrackId: null,
    };
}

describe('restoreSnapshot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.project.value = { initialized: true, loading: false };
        mocks.settledProjectId.value = OWNER_PROJECT_ID;
        mocks.markerStoreValue.value = { markers: [], sections: [] };
        mocks.takeLaneStoreValue.value = { lanes: [] };
        mocks.trackStoreValue.value = { tracks: [], selectedTrackId: null };
        mocks.arrangementStoreValue.value = { arrangements: [], activeArrangementId: 'active' };
        mocks.timeSignatureMapStoreValue.value = { changes: [] };
        mocks.automationStoreValue.value = { lanes: [] };
        mocks.midiStoreValue.value = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };
        mocks.transportStoreValue.value = { tempo: 120 };
        mocks.tempoMapStoreValue.value = { changes: [] };
        mocks.loopStationValue.value = { slots: [] };
    });

    it('delegates each present snapshot field to its owning module use case', () => {
        const payload = {
            tracks: { tracks: [], selectedTrackId: null },
            markers: { markers: [], sections: [] },
            transport: { tempo: 132 },
            midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
            automation: { lanes: [] },
            tempoMap: { changes: [{ id: 'tempo-1', beat: 0, tempo: 60, curve: 'instant' }] },
            takeLanes: { lanes: [] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(true);

        expect(mocks.restoreTrackSnapshot).toHaveBeenCalledWith(payload.tracks, { settleInterruptedFreezes: true });
        expect(mocks.restoreArrangementMetadataSnapshot).toHaveBeenCalledWith({
            markers: payload.markers,
            takeLanes: payload.takeLanes,
        });
        expect(mocks.restoreTransportSnapshot).toHaveBeenCalledWith(payload.transport);
        expect(mocks.setMidiStoreState).toHaveBeenCalledWith(payload.midi);
        expect(mocks.restoreAutomationSnapshot).toHaveBeenCalledWith(payload.automation);
        expect(mocks.restoreTimelineMapSnapshot).toHaveBeenCalledWith({
            tempoMap: payload.tempoMap,
            timeSignatureMap: mocks.timeSignatureMapStoreValue.value,
        });
    });

    it('does not restore stores whose top-level snapshot fields are absent', () => {
        const tracks = { tracks: [], selectedTrackId: null };

        expect(restoreSnapshot(snapshot({ tracks }))).toBe(true);

        expect(mocks.restoreTrackSnapshot).toHaveBeenCalledWith(tracks, { settleInterruptedFreezes: true });
        expect(mocks.restoreArrangementMetadataSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTransportSnapshot).not.toHaveBeenCalled();
        expect(mocks.setMidiStoreState).not.toHaveBeenCalled();
        expect(mocks.restoreAutomationSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
    });

    it('restores a legacy payload without timeline slots while holding the live take-lane state', () => {
        const payload = {
            tracks: { tracks: [], selectedTrackId: null },
            markers: { markers: [], sections: [] },
            transport: { tempo: 132 },
            midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
            automation: { lanes: [] },
        };
        const liveLanes = { lanes: [{ id: 'lane-1', trackId: 'track-1', takes: [], activeCompRegions: [] }] };
        mocks.takeLaneStoreValue.value = liveLanes;

        expect(restoreSnapshot(snapshot(payload))).toBe(true);

        // No tempo-map write: the legacy snapshot never carried one, so the
        // live map stands.
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        // The metadata route still restores the captured markers while the
        // absent takeLanes section holds its live state.
        expect(mocks.restoreArrangementMetadataSnapshot).toHaveBeenCalledWith({
            markers: payload.markers,
            takeLanes: liveLanes,
        });
    });

    it('restores a tempo-map-only payload while holding the live time-signature map', () => {
        const payload = { tempoMap: { changes: [] } };
        const liveTimeSignatures = { changes: [{ id: 'ts-1', beat: 0, numerator: 7, denominator: 8 }] };
        mocks.timeSignatureMapStoreValue.value = liveTimeSignatures;

        expect(restoreSnapshot(snapshot(payload))).toBe(true);

        expect(mocks.restoreTimelineMapSnapshot).toHaveBeenCalledWith({
            tempoMap: payload.tempoMap,
            timeSignatureMap: liveTimeSignatures,
        });
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('refuses a version whose captured loop would be dropped, before any owning write', () => {
        const loop = makeLoop();
        const payload = {
            tracks: audioTracks('track-a'),
            loopStation: { slots: [loop] },
            tempoMap: { changes: [] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            'Refusing version restore: it would drop or orphan committed Loop Station loops.'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('refuses a version whose target tracks would orphan current committed loop owners', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [loop] };
        const payload = {
            tracks: audioTracks('track-b'),
            loopStation: { slots: [loop] },
            tempoMap: { changes: [] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('allows a loop owner track that survives only in an inactive arrangement', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [loop] };
        mocks.trackStoreValue.value = audioTracks('track-b');
        mocks.arrangementStoreValue.value = {
            arrangements: [
                { id: 'active', name: 'Active', tracks: audioTracks('track-b') },
                { id: 'inactive', name: 'Inactive', tracks: audioTracks('track-a') },
            ],
            activeArrangementId: 'active',
        };
        const payload = {
            tracks: audioTracks('track-b'),
            loopStation: { slots: [loop] },
            tempoMap: { changes: [] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(true);

        expect(mocks.restoreTrackSnapshot).toHaveBeenCalledWith(payload.tracks, {
            settleInterruptedFreezes: true,
        });
        expect(mocks.restoreTimelineMapSnapshot).toHaveBeenCalled();
        expect(mocks.logger.warn).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('restores a legacy snapshot whose committed loops still carry retired fadeBeats and layer mute/volume', () => {
        const canonicalLoop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [canonicalLoop] };
        mocks.trackStoreValue.value = audioTracks('track-a');
        const payload = {
            tracks: audioTracks('track-a'),
            loopStation: {
                slots: [
                    {
                        ...canonicalLoop,
                        fadeBeats: 0.125,
                        layers: canonicalLoop.layers.map((layer) => ({ ...layer, muted: true, volume: 0.25 })),
                    },
                ],
            },
            tempoMap: { changes: [] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(true);

        expect(mocks.restoreTrackSnapshot).toHaveBeenCalledWith(payload.tracks, {
            settleInterruptedFreezes: true,
        });
        expect(mocks.restoreTimelineMapSnapshot).toHaveBeenCalled();
        expect(mocks.logger.warn).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('still refuses a loop owner found only as a non-audio track in an inactive arrangement', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [loop] };
        mocks.trackStoreValue.value = audioTracks('track-b');
        mocks.arrangementStoreValue.value = {
            arrangements: [
                { id: 'active', name: 'Active', tracks: audioTracks('track-b') },
                {
                    id: 'inactive',
                    name: 'Inactive',
                    tracks: { tracks: [{ id: 'track-a', kind: 'midi' }], selectedTrackId: null },
                },
            ],
            activeArrangementId: 'active',
        };
        const payload = {
            tracks: audioTracks('track-b'),
            loopStation: { slots: [loop] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            'Refusing version restore: it would drop or orphan committed Loop Station loops.'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('refuses a version whose captured loop content changed since it was captured', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [{ ...loop, volume: 0.5 }] };
        const payload = {
            tracks: audioTracks('track-a'),
            loopStation: { slots: [loop] },
            tempoMap: { changes: [] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('allows a version whose loops are a preserved subset and whose current loop owners survive', () => {
        const loopA = makeLoop('track-a', 'loop-a');
        const loopB = makeLoop('track-b', 'loop-b');
        mocks.loopStationValue.value = { slots: [loopA, loopB] };
        const payload = {
            tracks: audioTracks('track-a', 'track-b'),
            loopStation: { slots: [loopA] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(true);

        expect(mocks.restoreTrackSnapshot).toHaveBeenCalledWith(payload.tracks, {
            settleInterruptedFreezes: true,
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('refuses missing or invalid target loop data only while current loops exist', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [loop] };
        const tracks = audioTracks('track-a');
        expect(restoreSnapshot(snapshot({ tracks }))).toBe(false);
        expect(
            restoreSnapshot(
                snapshot({
                    tracks,
                    loopStation: { slots: [{ ...loop, layers: [] }] },
                })
            )
        ).toBe(false);

        mocks.loopStationValue.value = { slots: [] };
        expect(restoreSnapshot(snapshot({ tracks }))).toBe(true);
        expect(mocks.restoreTrackSnapshot).toHaveBeenCalled();
    });

    it('refuses a no-tracks payload with missing loopStation while current loops exist', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [loop] };
        mocks.trackStoreValue.value = audioTracks('track-a');
        const payload = {
            tempoMap: { changes: [] },
            markers: { markers: [], sections: [] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            'Refusing version restore: it would drop or orphan committed Loop Station loops.'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreArrangementMetadataSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTransportSnapshot).not.toHaveBeenCalled();
        expect(mocks.setMidiStoreState).not.toHaveBeenCalled();
        expect(mocks.restoreAutomationSnapshot).not.toHaveBeenCalled();
    });

    it('refuses a no-tracks payload with invalid loopStation while current loops exist', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [loop] };
        mocks.trackStoreValue.value = audioTracks('track-a');
        const payload = {
            tempoMap: { changes: [] },
            markers: { markers: [], sections: [] },
            loopStation: { slots: [{ ...loop, layers: [] }] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            'Refusing version restore: it would drop or orphan committed Loop Station loops.'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreArrangementMetadataSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTransportSnapshot).not.toHaveBeenCalled();
        expect(mocks.setMidiStoreState).not.toHaveBeenCalled();
        expect(mocks.restoreAutomationSnapshot).not.toHaveBeenCalled();
    });

    it('refuses a no-tracks target loopStation while current committed loops are empty', () => {
        const loop = makeLoop();
        const payload = { loopStation: { slots: [loop] }, tempoMap: { changes: [] } };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            'Refusing version restore: it would drop or orphan committed Loop Station loops.'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('refuses a no-tracks target with invalid loopStation while current committed loops are empty', () => {
        const loop = makeLoop();
        const payload = { loopStation: { slots: [{ ...loop, layers: [] }] }, tempoMap: { changes: [] } };

        expect(restoreSnapshot(snapshot(payload))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            'Refusing version restore: it would drop or orphan committed Loop Station loops.'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('guards a loop-only target before the no-restorable-field return', () => {
        const loop = makeLoop();

        expect(restoreSnapshot(snapshot({ loopStation: { slots: [loop] } }))).toBe(false);

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            'Refusing version restore: it would drop or orphan committed Loop Station loops.'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This version cannot be restored because it would drop or orphan committed Loop Station loops.',
            'warning'
        );
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreArrangementMetadataSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTransportSnapshot).not.toHaveBeenCalled();
        expect(mocks.setMidiStoreState).not.toHaveBeenCalled();
        expect(mocks.restoreAutomationSnapshot).not.toHaveBeenCalled();
    });

    it('restores a no-tracks payload that preserves current loop metadata and active owners', () => {
        const loop = makeLoop('track-a');
        mocks.loopStationValue.value = { slots: [loop] };
        mocks.trackStoreValue.value = audioTracks('track-a');
        const payload = {
            tempoMap: { changes: [] },
            markers: { markers: [], sections: [] },
            loopStation: { slots: [loop] },
        };

        expect(restoreSnapshot(snapshot(payload))).toBe(true);

        expect(mocks.restoreTimelineMapSnapshot).toHaveBeenCalled();
        expect(mocks.restoreArrangementMetadataSnapshot).toHaveBeenCalled();
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
        expect(mocks.logger.warn).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('round-trips a captured committed loop station snapshot through restore', () => {
        const loop = makeLoop('track-a');
        mocks.trackStoreValue.value = audioTracks('track-a');
        mocks.markerStoreValue.value = { markers: [], sections: [] };
        mocks.takeLaneStoreValue.value = { lanes: [] };
        mocks.automationStoreValue.value = { lanes: [] };
        mocks.midiStoreValue.value = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };
        mocks.transportStoreValue.value = { tempo: 120 };
        mocks.tempoMapStoreValue.value = { changes: [] };
        mocks.loopStationValue.value = { slots: [loop] };

        const captured = captureSnapshot();
        if (!captured) {
            throw new Error('expected a captured snapshot');
        }
        const parsed: unknown = JSON.parse(captured.data);
        if (typeof parsed !== 'object' || parsed === null) {
            throw new Error('expected a serialized snapshot object');
        }
        expect(Reflect.get(parsed, 'loopStation')).toEqual({ slots: [loop] });

        expect(restoreSnapshot(captured)).toBe(true);
        expect(mocks.restoreTrackSnapshot).toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('should log when snapshot JSON is corrupt', () => {
        expect(restoreSnapshot(snapshot('{not json'))).toBe(false);

        expect(mocks.logger.error).toHaveBeenCalledWith(expect.any(Error));
    });

    it.each([
        { label: 'ownerless snapshot', value: { data: '{}', size: 2 } },
        { label: 'foreign snapshot', value: snapshot({}, 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb') },
        { label: 'empty payload', value: snapshot('') },
        { label: 'object with no restorable fields', value: snapshot({ timestamp: 1 }) },
    ])('refuses an $label before any owning write', ({ value }) => {
        expect(restoreSnapshot(value)).toBe(false);

        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreArrangementMetadataSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTransportSnapshot).not.toHaveBeenCalled();
        expect(mocks.setMidiStoreState).not.toHaveBeenCalled();
        expect(mocks.restoreAutomationSnapshot).not.toHaveBeenCalled();
        expect(mocks.restoreTimelineMapSnapshot).not.toHaveBeenCalled();
    });

    it.each([
        { label: 'uninitialized', project: { initialized: false, loading: false } },
        { label: 'loading', project: { initialized: true, loading: true } },
    ])('refuses restore while the active project is $label', ({ project }) => {
        mocks.project.value = project;
        mocks.settledProjectId.value = undefined;

        expect(restoreSnapshot(snapshot({ tracks: { tracks: [] } }))).toBe(false);
        expect(mocks.restoreTrackSnapshot).not.toHaveBeenCalled();
    });

    it('propagates an owning write failure instead of reporting refusal or success', () => {
        const failure = new Error('track restore failed');
        mocks.restoreTrackSnapshot.mockImplementationOnce(() => {
            throw failure;
        });

        expect(() => restoreSnapshot(snapshot({ tracks: { tracks: [] } }))).toThrow(failure);
    });
});
