import { afterEach, describe, expect, it } from 'vitest';

import { markerStore, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';

import {
    CURRENT_PROJECT_VERSION,
    deriveProjectIdFromMeta,
    type ProjectData,
    type ProjectTrack,
} from '../../../../models/ProjectData';
import { arrangementStore, defaultArrangementStoreState } from '../../../../stores/arrangementStore';
import { collectProjectAudioBufferIds } from '../collectProjectAudioBufferIds';
import { hydrateArrangementStoreFromProjectData } from '../hydrateArrangementStoreFromProjectData';
import { isHydratableProjectData } from '../isHydratableProjectData';

function projectTrack(id: string, bufferId: string, useRuntimeAlias = false): ProjectTrack {
    const clip = {
        id: `${id}-clip`,
        trackId: id,
        name: `${id} clip`,
        startBeat: 0,
        endBeat: 4,
        type: 'audio' as const,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
        bufferId: useRuntimeAlias ? undefined : bufferId,
        audioBufferId: useRuntimeAlias ? bufferId : undefined,
    };

    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [clip],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: `${id}-alternative`,
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function projectData(): ProjectData {
    return {
        version: CURRENT_PROJECT_VERSION,
        meta: {
            name: 'Saved project',
            createdAt: 1,
            updatedAt: 2,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 16,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 1,
        },
        arrangement: { tracks: [] },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 1, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

describe('hydrateArrangementStoreFromProjectData', () => {
    it('owns inline fallback and saved arrangement expression independently of the imported source', () => {
        const inlineData = projectData();
        const track = projectTrack('midi-track', 'unused');
        const sourceNote = {
            id: 'inline-note',
            pitch: 60,
            startBeat: 0,
            duration: 2,
            velocity: 100,
            expression: { pressure: [{ offsetBeats: 0.5, value: 90 }] },
        };
        track.clips[0] = { ...track.clips[0]!, type: 'midi', notes: [sourceNote] };
        inlineData.arrangement.tracks = [track];
        hydrateArrangementStoreFromProjectData({ data: inlineData });
        sourceNote.expression.pressure[0]!.value = 10;
        sourceNote.expression.pressure.push({ offsetBeats: 1, value: 20 });
        expect(midiStore.value?.notesByClipId[track.clips[0].id]?.[0]?.expression?.pressure).toEqual([
            { offsetBeats: 0.5, value: 90 },
        ]);
        expect(midiStore.value?.notesByClipId[track.clips[0].id]?.[0]).not.toHaveProperty('slide');

        const savedData = projectData();
        const savedNote = {
            id: 'saved-note',
            pitch: 61,
            startBeat: 0,
            duration: 2,
            velocity: 100,
            expression: { slide: [{ offsetBeats: 0.5, value: 80 }] },
        };
        savedData.arrangements = [
            {
                id: 'saved',
                name: 'Saved',
                tracks: { tracks: [track], selectedTrackId: 'midi-track' },
                midi: { notesByClipId: { [track.clips[0].id]: [savedNote] }, ccByClipId: {}, pitchBendByClipId: {} },
            },
        ];
        savedData.activeArrangementId = 'saved';
        hydrateArrangementStoreFromProjectData({ data: savedData, preserveSavedArrangements: true });
        savedNote.expression.slide[0]!.value = 10;
        savedNote.expression.slide.push({ offsetBeats: 1, value: 20 });
        expect(
            arrangementStore.value?.arrangements[0]?.midi.notesByClipId[track.clips[0].id]?.[0]?.expression?.slide
        ).toEqual([{ offsetBeats: 0.5, value: 80 }]);
        expect(midiStore.value?.notesByClipId[track.clips[0].id]?.[0]?.expression?.slide).toEqual([
            { offsetBeats: 0.5, value: 80 },
        ]);
        expect(arrangementStore.value?.arrangements[0]?.midi.notesByClipId[track.clips[0].id]?.[0]).not.toHaveProperty(
            'slide'
        );
        expect(midiStore.value?.notesByClipId[track.clips[0].id]?.[0]).not.toHaveProperty('slide');
    });
    it('keeps absent, stored-zero and non-zero bend and pressure apart on inline clip notes', () => {
        const data = projectData();
        const track = projectTrack('midi-track', 'unused');
        const base = { pitch: 60, startBeat: 0, duration: 1, velocity: 100 };
        track.clips[0] = {
            ...track.clips[0]!,
            type: 'midi',
            notes: [
                { ...base, id: 'absent' },
                { ...base, id: 'zero', pressure: 0, pitchBend: 0 },
                { ...base, id: 'bent', pressure: 80, pitchBend: -2048, pitchBendRangeSemitones: 12 },
            ],
        };
        data.arrangement.tracks = [track];

        hydrateArrangementStoreFromProjectData({ data });

        const notes = midiStore.value?.notesByClipId[track.clips[0].id];
        expect(notes?.[0]).not.toHaveProperty('pitchBend');
        expect(notes?.[0]).not.toHaveProperty('pressure');
        expect(notes?.[1]).toMatchObject({ pitchBend: 0, pressure: 0 });
        expect(notes?.[2]).toMatchObject({ pitchBend: -2048, pressure: 80, pitchBendRangeSemitones: 12 });
    });

    afterEach(() => {
        arrangementStore.set(structuredClone(defaultArrangementStoreState));
        trackStore.set({ tracks: [], selectedTrackId: null });
        automationStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        tempoMapStore.set({ changes: [] });
        timeSignatureMapStore.set({ changes: [] });
        markerStore.set({ markers: [], sections: [] });
        takeLaneStore.set({ lanes: [] });
    });

    it('preserves saved arrangement identities and hydrates canonical and legacy clip fields', () => {
        const data = projectData();
        data.midi.probabilitySeed = 3_735_928_559;
        data.arrangements = [
            {
                id: 'arrangement-a',
                name: 'Verse',
                tracks: { tracks: [projectTrack('track-a', 'buffer-a')], selectedTrackId: null },
                automation: { lanes: [] },
                midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
            },
            {
                id: 'arrangement-b',
                name: 'Chorus',
                tracks: { tracks: [projectTrack('track-b', 'buffer-b', true)], selectedTrackId: 'track-b' },
                automation: { lanes: [] },
                midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                tempoMap: { changes: [{ id: 'tempo-b', beat: 0, tempo: 128, curve: 'linear' }] },
                timeSignatureMap: {
                    changes: [{ id: 'meter-b', beat: 0, numerator: 3, denominator: 4 }],
                },
                markers: {
                    markers: [{ id: 'marker-b', beat: 4, name: 'Chorus', color: '#fff' }],
                    sections: [],
                },
                takeLanes: { lanes: [] },
            },
        ];
        data.activeArrangementId = 'arrangement-b';

        hydrateArrangementStoreFromProjectData({ data, preserveSavedArrangements: true });

        const state = arrangementStore.value;
        expect(state?.arrangements.map(({ id, name }) => ({ id, name }))).toEqual([
            { id: 'arrangement-a', name: 'Verse' },
            { id: 'arrangement-b', name: 'Chorus' },
        ]);
        expect(state?.activeArrangementId).toBe('arrangement-b');
        expect(state?.arrangements[0]?.tracks.tracks[0]?.clips[0]?.audioBufferId).toBe('buffer-a');
        expect(state?.arrangements[1]?.tracks.tracks[0]?.clips[0]?.audioBufferId).toBe('buffer-b');
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-b']);
        expect(tempoMapStore.value?.changes).toEqual([{ id: 'tempo-b', beat: 0, tempo: 128, curve: 'linear' }]);
        expect(timeSignatureMapStore.value?.changes).toEqual([
            { id: 'meter-b', beat: 0, numerator: 3, denominator: 4 },
        ]);
        expect(markerStore.value?.markers.map((marker) => marker.id)).toEqual(['marker-b']);
        expect(midiStore.value?.probabilitySeed).toBe(3_735_928_559);
    });

    it('breaks parent cycles in saved arrangements, including the ones that are not active', () => {
        const data = projectData();
        const cyclic = (id: string, parentId: string): ProjectTrack => ({
            ...projectTrack(id, `${id}-buffer`),
            kind: 'folder',
            parentId,
        });
        data.arrangements = [
            {
                id: 'active',
                name: 'Active',
                tracks: { tracks: [projectTrack('active-track', 'active-buffer')], selectedTrackId: null },
            },
            {
                id: 'inactive',
                name: 'Inactive',
                tracks: {
                    tracks: [cyclic('folder-b', 'folder-a'), cyclic('folder-a', 'folder-b')],
                    selectedTrackId: null,
                },
            },
        ];
        data.activeArrangementId = 'active';

        hydrateArrangementStoreFromProjectData({ data, preserveSavedArrangements: true });

        const inactive = arrangementStore.value?.arrangements.find((snapshot) => snapshot.id === 'inactive');
        expect(inactive?.tracks.tracks.map((track) => [track.id, track.parentId])).toEqual([
            ['folder-b', 'folder-a'],
            ['folder-a', null],
        ]);
    });

    it('uses empty MIDI and automation state for accepted sparse snapshots', () => {
        const completeData = projectData();
        const sparseData = { ...completeData, midi: undefined, automation: undefined };

        hydrateArrangementStoreFromProjectData({ data: sparseData });

        expect(arrangementStore.value?.arrangements[0]?.midi).toEqual({
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(arrangementStore.value?.arrangements[0]?.automation).toEqual({ lanes: [] });
    });

    it('uses the first saved arrangement consistently when the active id is invalid', () => {
        const data = projectData();
        data.arrangement.tracks = [projectTrack('top-level', 'top-level-buffer')];
        data.arrangements = [
            {
                id: 'first',
                name: 'First',
                tracks: { tracks: [projectTrack('first-track', 'first-buffer')], selectedTrackId: 'first-track' },
            },
            {
                id: 'second',
                name: 'Second',
                tracks: { tracks: [projectTrack('second-track', 'second-buffer')], selectedTrackId: null },
            },
        ];
        data.activeArrangementId = 'missing';

        hydrateArrangementStoreFromProjectData({ data, preserveSavedArrangements: true });

        expect(arrangementStore.value?.activeArrangementId).toBe('first');
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['first-track']);
        expect(collectProjectAudioBufferIds({ data })).toEqual(['first-buffer']);
    });
});

describe('project take admission and hydration', () => {
    it.each(['top-level', 'saved arrangement', 'saved arrangement fallback'])(
        'retains selected legacy and placed passes through %s hydration',
        (route) => {
            const data = projectData();
            data.meta.projectId = deriveProjectIdFromMeta(data.meta);
            const track = projectTrack('take-track', 'take-buffer');
            data.arrangement.tracks = [track];
            const take = {
                id: 'legacy',
                clipId: track.clips[0]!.id,
                name: 'Legacy',
                startBeat: 0,
                endBeat: 4,
                selected: true,
            };
            const takes = [
                take,
                { ...take, id: 'offset-only', sourceOffsetBeats: 0 },
                { ...take, id: 'placed', sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2 },
                { ...take, id: 'canonical-zero', sourceOffsetBeats: 8, sourceOffsetSeconds: 0 },
                {
                    ...take,
                    id: 'canonical-pass',
                    sourceOffsetBeats: 4,
                    sourceOffsetSeconds: 0.5,
                    passAnchorSeconds: -2,
                    passDepthSeconds: 2,
                    passSourceEndSeconds: 4,
                    passOriginBeat: 0,
                    passOriginSourceSeconds: -1,
                },
            ];
            const takeLanes = {
                lanes: [
                    {
                        id: 'take-lane',
                        trackId: track.id,
                        takes,
                        activeCompRegions: takes.map((item, index) => ({
                            startBeat: index,
                            endBeat: index + 1,
                            takeId: item.id,
                        })),
                    },
                ],
            };
            if (route !== 'saved arrangement') {
                data.takeLanes = takeLanes;
            }
            if (route !== 'top-level') {
                data.arrangements = [
                    {
                        id: 'saved',
                        name: 'Saved',
                        tracks: { tracks: [track], selectedTrackId: track.id },
                    },
                ];
                if (route === 'saved arrangement') {
                    data.arrangements[0]!.takeLanes = takeLanes;
                }
                data.activeArrangementId = 'saved';
            }
            const serialized = JSON.stringify(data);
            const roundtrip: unknown = JSON.parse(serialized);
            expect(isHydratableProjectData(roundtrip)).toBe(true);
            if (!isHydratableProjectData(roundtrip)) {
                throw new Error('Valid take project rejected');
            }
            hydrateArrangementStoreFromProjectData({ data: roundtrip, preserveSavedArrangements: true });
            expect(trackStore.value?.tracks[0]?.clips[0]?.id).toBe(take.clipId);
            expect(takeLaneStore.value).toEqual(takeLanes);
            expect(arrangementStore.value?.arrangements[0]?.takeLanes).toEqual(takeLanes);
        }
    );
    afterEach(() => {
        arrangementStore.set(structuredClone(defaultArrangementStoreState));
        trackStore.set({ tracks: [], selectedTrackId: null });
        automationStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        tempoMapStore.set({ changes: [] });
        timeSignatureMapStore.set({ changes: [] });
        markerStore.set({ markers: [], sections: [] });
        takeLaneStore.set({ lanes: [] });
    });
});

const takeRangeRoutes = ['top-level', 'active saved arrangement', 'inactive saved arrangement'] as const;
type TakeRangeRoute = (typeof takeRangeRoutes)[number];

describe('project take time range admission and hydration', () => {
    function takeRangeData(route: TakeRangeRoute, startBeat: number, endBeat: number) {
        const data = projectData();
        data.meta.projectId = deriveProjectIdFromMeta(data.meta);
        const track = projectTrack('take-track', 'take-buffer');
        data.arrangement.tracks = [track];
        const takeLanes = {
            lanes: [
                {
                    id: 'take-lane',
                    trackId: track.id,
                    takes: [
                        {
                            id: 'selected-take',
                            clipId: track.clips[0]!.id,
                            name: 'Selected',
                            startBeat,
                            endBeat,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [{ startBeat, endBeat, takeId: 'selected-take' }],
                },
            ],
        };
        if (route === 'top-level') {
            data.takeLanes = takeLanes;
        } else if (route === 'active saved arrangement') {
            data.arrangements = [{ id: 'saved', name: 'Saved', takeLanes }];
            data.activeArrangementId = 'saved';
        } else {
            data.arrangements = [
                { id: 'first', name: 'First' },
                { id: 'saved', name: 'Saved', takeLanes },
            ];
            data.activeArrangementId = 'first';
        }
        return { data, takeLanes };
    }

    function hydratedTakeLanes(route: TakeRangeRoute) {
        if (route === 'inactive saved arrangement') {
            return arrangementStore.value?.arrangements.find((item) => item.id === 'saved')?.takeLanes;
        }
        return takeLaneStore.value;
    }

    afterEach(() => {
        arrangementStore.set(structuredClone(defaultArrangementStoreState));
        trackStore.set({ tracks: [], selectedTrackId: null });
        automationStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        tempoMapStore.set({ changes: [] });
        timeSignatureMapStore.set({ changes: [] });
        markerStore.set({ markers: [], sections: [] });
        takeLaneStore.set({ lanes: [] });
    });

    it.each(
        takeRangeRoutes.flatMap((route) =>
            [
                { startBeat: 0, endBeat: 4 },
                { startBeat: 2, endBeat: 2 },
            ].map((range) => ({ route, ...range }))
        )
    )(
        'retains a selected take and its comp region for range from $startBeat to $endBeat through $route hydration',
        ({ route, startBeat, endBeat }) => {
            const { data, takeLanes } = takeRangeData(route, startBeat, endBeat);
            const content = JSON.stringify(data);
            const roundtrip: unknown = JSON.parse(content);
            expect(isHydratableProjectData(roundtrip)).toBe(true);
            if (!isHydratableProjectData(roundtrip)) {
                throw new Error('Valid take time range rejected');
            }
            hydrateArrangementStoreFromProjectData({ data: roundtrip, preserveSavedArrangements: true });
            expect(hydratedTakeLanes(route)).toEqual(takeLanes);
        }
    );

    it.each(
        (['top-level', 'active saved arrangement'] as const).flatMap((route) =>
            [
                { startBeat: -1, endBeat: 4 },
                { startBeat: 4, endBeat: 2 },
            ].map((range) => ({ route, ...range }))
        )
    )(
        'rejects malformed take range from $startBeat to $endBeat in $route where hydration would drop its selected material',
        ({ route, startBeat, endBeat }) => {
            const { data } = takeRangeData(route, startBeat, endBeat);
            const content = JSON.stringify(data);
            const roundtrip: unknown = JSON.parse(content);
            expect(isHydratableProjectData(roundtrip)).toBe(false);
            // Bypassing admission shows the loss the rejection prevents: the take
            // sanitizer drops the take and the comp region that depends on it.
            hydrateArrangementStoreFromProjectData({ data, preserveSavedArrangements: true });
            const hydrated = hydratedTakeLanes(route);
            expect(hydrated?.lanes.flatMap((lane) => lane.takes)).toEqual([]);
            expect(hydrated?.lanes.flatMap((lane) => lane.activeCompRegions)).toEqual([]);
        }
    );
});

describe('project comp region time range admission and hydration', () => {
    function compRegionRangeData(route: TakeRangeRoute, startBeat: number, endBeat: number) {
        const data = projectData();
        data.meta.projectId = deriveProjectIdFromMeta(data.meta);
        const track = projectTrack('take-track', 'take-buffer');
        data.arrangement.tracks = [track];
        const takeLanes = {
            lanes: [
                {
                    id: 'take-lane',
                    trackId: track.id,
                    takes: [
                        {
                            id: 'selected-take',
                            clipId: track.clips[0]!.id,
                            name: 'Selected',
                            startBeat: 0,
                            endBeat: 4,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [{ startBeat, endBeat, takeId: 'selected-take' }],
                },
            ],
        };
        if (route === 'top-level') {
            data.takeLanes = takeLanes;
        } else if (route === 'active saved arrangement') {
            data.arrangements = [{ id: 'saved', name: 'Saved', takeLanes }];
            data.activeArrangementId = 'saved';
        } else {
            data.arrangements = [
                { id: 'first', name: 'First' },
                { id: 'saved', name: 'Saved', takeLanes },
            ];
            data.activeArrangementId = 'first';
        }
        return { data, takeLanes };
    }

    function hydratedTakeLanes(route: TakeRangeRoute) {
        if (route === 'inactive saved arrangement') {
            return arrangementStore.value?.arrangements.find((item) => item.id === 'saved')?.takeLanes;
        }
        return takeLaneStore.value;
    }

    afterEach(() => {
        arrangementStore.set(structuredClone(defaultArrangementStoreState));
        trackStore.set({ tracks: [], selectedTrackId: null });
        automationStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        tempoMapStore.set({ changes: [] });
        timeSignatureMapStore.set({ changes: [] });
        markerStore.set({ markers: [], sections: [] });
        takeLaneStore.set({ lanes: [] });
    });

    it.each(
        takeRangeRoutes.flatMap((route) =>
            [
                { startBeat: 0, endBeat: 2 },
                { startBeat: 2, endBeat: 2 },
            ].map((range) => ({ route, ...range }))
        )
    )(
        'retains a valid take and its comp region for range from $startBeat to $endBeat through $route hydration',
        ({ route, startBeat, endBeat }) => {
            const { data, takeLanes } = compRegionRangeData(route, startBeat, endBeat);
            const content = JSON.stringify(data);
            const roundtrip: unknown = JSON.parse(content);
            expect(isHydratableProjectData(roundtrip)).toBe(true);
            if (!isHydratableProjectData(roundtrip)) {
                throw new Error('Valid comp region time range rejected');
            }
            hydrateArrangementStoreFromProjectData({ data: roundtrip, preserveSavedArrangements: true });
            expect(hydratedTakeLanes(route)).toEqual(takeLanes);
        }
    );

    it.each(
        (['top-level', 'active saved arrangement'] as const).flatMap((route) =>
            [
                { startBeat: -1, endBeat: 2 },
                { startBeat: 3, endBeat: 2 },
            ].map((range) => ({ route, ...range }))
        )
    )(
        'rejects malformed comp region range from $startBeat to $endBeat in $route where hydration would drop the comp region',
        ({ route, startBeat, endBeat }) => {
            const { data, takeLanes } = compRegionRangeData(route, startBeat, endBeat);
            const content = JSON.stringify(data);
            const roundtrip: unknown = JSON.parse(content);
            expect(isHydratableProjectData(roundtrip)).toBe(false);
            hydrateArrangementStoreFromProjectData({ data, preserveSavedArrangements: true });
            const hydrated = hydratedTakeLanes(route);
            expect(hydrated?.lanes.flatMap((lane) => lane.takes)).toEqual(takeLanes.lanes[0]!.takes);
            expect(hydrated?.lanes.flatMap((lane) => lane.activeCompRegions)).toEqual([]);
        }
    );
});
