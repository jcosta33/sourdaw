import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const settledProjectId: { value: string | undefined } = {
        value: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
    };
    const loopStationValue: { value: unknown } = { value: {} };
    return {
        tracks: { value: {} },
        markers: { value: {} },
        automation: { value: {} },
        midi: { value: {} },
        transport: { value: {} },
        tempoMap: { value: {} },
        takeLanes: { value: {} },
        loopStation: loopStationValue,
        project: { value: { initialized: true, loading: false, identityPersistencePending: false } },
        settledProjectId,
    };
});

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: {
        get value() {
            return mocks.tracks.value;
        },
    },
    markerStore: {
        get value() {
            return mocks.markers.value;
        },
    },
    takeLaneStore: {
        get value() {
            return mocks.takeLanes.value;
        },
    },
}));
vi.mock('#/modules/Automation/stores', () => ({
    automationStore: {
        get value() {
            return mocks.automation.value;
        },
    },
}));
vi.mock('#/modules/MIDI/stores', () => ({
    midiStore: {
        get value() {
            return mocks.midi.value;
        },
    },
}));
vi.mock('#/modules/SessionLauncher/stores', () => ({
    committedLoopStationStore: {
        get value() {
            return mocks.loopStation.value;
        },
    },
}));
vi.mock('#/modules/Transport/stores', () => ({
    transportStore: {
        get value() {
            return mocks.transport.value;
        },
    },
    tempoMapStore: {
        get value() {
            return mocks.tempoMap.value;
        },
    },
}));
vi.mock('#/modules/Project/stores', () => ({
    getSettledProjectId: () => mocks.settledProjectId.value,
    projectStore: {
        get value() {
            return mocks.project.value;
        },
    },
}));

const { captureSnapshot } = await import('../captureSnapshot');

describe('captureSnapshot', () => {
    beforeEach(() => {
        mocks.tracks.value = { tracks: [{ id: 't1' }] };
        mocks.markers.value = { markers: [] };
        mocks.automation.value = { lanes: [] };
        mocks.midi.value = { notesByClipId: {} };
        mocks.transport.value = { tempo: 120 };
        mocks.tempoMap.value = { changes: [] };
        mocks.takeLanes.value = { lanes: [] };
        mocks.loopStation.value = { slots: [] };
        mocks.project.value = { initialized: true, loading: false, identityPersistencePending: false };
        mocks.settledProjectId.value = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
    });

    it('serializes each store snapshot and reports the encoded byte size', () => {
        const snapshot = captureSnapshot();
        if (!snapshot) {
            throw new Error('expected a captured snapshot');
        }
        const parsed: unknown = JSON.parse(snapshot.data);
        if (typeof parsed !== 'object' || parsed === null) {
            throw new Error('expected serialized snapshot fields');
        }

        expect(snapshot.ownerProjectId).toBe('aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa');
        expect(Reflect.get(parsed, 'tracks')).toEqual(mocks.tracks.value);
        expect(Reflect.get(parsed, 'markers')).toEqual(mocks.markers.value);
        expect(Reflect.get(parsed, 'transport')).toEqual(mocks.transport.value);
        expect(Reflect.get(parsed, 'midi')).toEqual(mocks.midi.value);
        expect(Reflect.get(parsed, 'automation')).toEqual(mocks.automation.value);
        expect(Reflect.get(parsed, 'tempoMap')).toEqual(mocks.tempoMap.value);
        expect(Reflect.get(parsed, 'takeLanes')).toEqual(mocks.takeLanes.value);
        expect(Reflect.get(parsed, 'loopStation')).toEqual(mocks.loopStation.value);
        expect(typeof Reflect.get(parsed, 'timestamp')).toBe('number');
        expect(snapshot.size).toBe(new TextEncoder().encode(snapshot.data).byteLength);
    });

    it('captures committed loop station content and defaults it when the store is undefined', () => {
        const slots = [
            {
                id: 'loop-1',
                trackId: 'track-1',
                row: 0,
                column: 1,
                lengthBeats: 4,
                audioBufferId: 'loop-pcm',
                layers: [
                    {
                        id: 'loop-pcm',
                        layerIndex: 0,
                        recordedAt: '2026-12-10T12:00:00.000Z',
                        muted: false,
                        volume: 1,
                    },
                ],
                volume: 1,
                quantize: false,
                fadeBeats: 0.25,
            },
        ];
        mocks.loopStation.value = { slots };

        const captured = captureSnapshot();
        if (!captured) {
            throw new Error('expected a captured snapshot');
        }
        const parsed: unknown = JSON.parse(captured.data);
        if (typeof parsed !== 'object' || parsed === null) {
            throw new Error('expected a serialized snapshot object');
        }
        expect(Reflect.get(parsed, 'loopStation')).toEqual({ slots });

        mocks.loopStation.value = undefined;
        const fallback = captureSnapshot();
        if (!fallback) {
            throw new Error('expected a fallback snapshot');
        }
        const fallbackParsed: unknown = JSON.parse(fallback.data);
        if (typeof fallbackParsed !== 'object' || fallbackParsed === null) {
            throw new Error('expected a serialized fallback snapshot object');
        }
        expect(Reflect.get(fallbackParsed, 'loopStation')).toEqual({ slots: [] });
    });

    it.each([
        {
            label: 'uninitialized',
            project: { initialized: false, loading: false, identityPersistencePending: false },
            settledProjectId: undefined,
        },
        {
            label: 'loading',
            project: { initialized: true, loading: true, identityPersistencePending: false },
            settledProjectId: undefined,
        },
        {
            label: 'ownerless',
            project: { initialized: true, loading: false, identityPersistencePending: false },
            settledProjectId: undefined,
        },
    ])('refuses capture while the active project is $label', ({ project, settledProjectId }) => {
        mocks.project.value = project;
        mocks.settledProjectId.value = settledProjectId;

        expect(captureSnapshot()).toBeNull();
    });

    it('captures an initialized canonical project while its initial persistence is pending', () => {
        mocks.project.value = { initialized: true, loading: false, identityPersistencePending: true };

        expect(captureSnapshot()?.ownerProjectId).toBe('aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa');
    });
});
