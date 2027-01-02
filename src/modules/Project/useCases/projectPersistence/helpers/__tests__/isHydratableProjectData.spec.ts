import { describe, expect, it } from 'vitest';

import { defaultGrooveTemplateState, isGrooveTemplateState, sanitizeGrooveTemplateState } from '#/modules/MIDI/stores';

import {
    CURRENT_PROJECT_VERSION,
    deriveProjectIdFromMeta,
    type ProjectClip,
    type ProjectMeta,
} from '../../../../models/ProjectData';
import {
    isHydratableProjectData,
    type HydratableProjectData,
    type HydratableProjectTrack,
} from '../isHydratableProjectData';
import { normalizeLegacyProjectData } from '../normalizeLegacyProjectData';

function createProject(grooves: unknown): Record<string, unknown> {
    return {
        version: 1,
        meta: {
            name: 'Groove validation',
            createdAt: 0,
            updatedAt: 0,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        arrangement: { tracks: [] },
        grooves,
    };
}

function createValidGrooves(): typeof defaultGrooveTemplateState {
    return {
        templates: [
            ...structuredClone(defaultGrooveTemplateState.templates),
            {
                id: 'roundtrip-pocket',
                name: 'Roundtrip pocket',
                schemaVersion: 1,
                subdivision: '1/16',
                slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0.2 }],
                provenance: { type: 'user', sourceId: 'roundtrip-source' },
            },
        ],
        assignments: [
            {
                consumerType: 'clip',
                consumerId: 'roundtrip-clip',
                templateId: 'roundtrip-pocket',
                amount: 0.75,
            },
        ],
    };
}

describe('isHydratableProjectData groove invariants', () => {
    it('shares canonical groove invariants and preserves a JSON roundtrip', () => {
        const grooves = createValidGrooves();
        const roundtrip = JSON.parse(JSON.stringify(grooves)) as unknown;

        expect(isGrooveTemplateState(roundtrip)).toBe(true);
        expect(sanitizeGrooveTemplateState(roundtrip)).toEqual(grooves);
        expect(isHydratableProjectData(createProject(roundtrip))).toBe(true);
    });

    it.each([
        {
            name: 'duplicate slots',
            mutate: (grooves: ReturnType<typeof createValidGrooves>) => {
                grooves.templates.at(-1)!.slots.push({ index: 1, timingOffset: 0.2, dynamicsOffset: 0 });
            },
        },
        {
            name: 'empty provenance source ID',
            mutate: (grooves: ReturnType<typeof createValidGrooves>) => {
                grooves.templates.at(-1)!.provenance.sourceId = '';
            },
        },
        {
            name: 'empty assignment consumer ID',
            mutate: (grooves: ReturnType<typeof createValidGrooves>) => {
                grooves.assignments[0]!.consumerId = '';
            },
        },
    ])('rejects $name before hydration can sanitize it', ({ mutate }) => {
        const grooves = createValidGrooves();
        mutate(grooves);

        expect(isGrooveTemplateState(grooves)).toBe(false);
        expect(isHydratableProjectData(createProject(grooves))).toBe(false);
    });

    it('does not coerce malformed current-schema groove data into validity', () => {
        const grooves = createValidGrooves();
        grooves.templates.at(-1)!.slots[0]!.timingOffset = Number.NaN;
        const currentProject = normalizeLegacyProjectData(createProject(grooves));

        const normalized = normalizeLegacyProjectData(currentProject);

        expect(normalized).toEqual(currentProject);
        expect(isHydratableProjectData(normalized)).toBe(false);
    });

    it('accepts durable Yeast processor identity and rejects noncanonical IDs', () => {
        const project = {
            ...createProject(createValidGrooves()),
            yeast: {
                processors: [{ id: 'groove-1', type: 'groove', name: 'Groove', bypassed: false }],
            },
        };
        expect(isHydratableProjectData(project)).toBe(true);

        project.yeast.processors[0]!.id = ' groove-1 ';
        expect(isHydratableProjectData(project)).toBe(false);
    });

    it('rejects local Yeast view state in collaborative project data', () => {
        const project = {
            ...createProject(createValidGrooves()),
            yeast: {
                processors: [],
                uiLevel: 3,
            },
        };

        expect(isHydratableProjectData(project)).toBe(false);
    });
});

const validMetaWithoutProjectId: ProjectMeta = {
    name: 'My Project',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    keyRoot: 0,
    scaleName: 'major',
    tuning: { name: '12-TET', frequencies: [261.63, 293.66] },
};
const validMeta: ProjectMeta = {
    ...validMetaWithoutProjectId,
    projectId: deriveProjectIdFromMeta(validMetaWithoutProjectId),
};

const validClip: ProjectClip = {
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Clip 1',
    startBeat: 0,
    endBeat: 4,
    type: 'audio',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ffffff',
    locked: false,
    muted: false,
};

const validTrack: HydratableProjectTrack = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    clips: [validClip],
};

function buildValidProjectData(): HydratableProjectData {
    return {
        version: CURRENT_PROJECT_VERSION,
        meta: structuredClone(validMeta),
        arrangement: { tracks: [validTrack] },
    };
}

describe('isHydratableProjectData mixer snapshot collections', () => {
    const snapshot = {
        id: 'verse',
        name: 'Verse',
        createdAt: 1,
        channels: [{ trackId: 'track-1', gain: 0.5, pan: -10, muted: false, soloed: true }],
    };

    it('accepts legacy omission and losslessly readable current collections', () => {
        const project = buildValidProjectData();
        const { projectId: _projectId, ...legacyMeta } = project.meta;
        expect(isHydratableProjectData({ ...project, version: 1, meta: legacyMeta })).toBe(true);
        expect(isHydratableProjectData(project)).toBe(true);
        expect(isHydratableProjectData({ ...project, mixerSnapshots: { snapshots: [] } })).toBe(true);
        expect(isHydratableProjectData({ ...project, mixerSnapshots: { snapshots: [snapshot] } })).toBe(true);
    });

    it.each([
        { name: 'an explicit undefined', payload: undefined },
        { name: 'null', payload: null },
        { name: 'an unknown shape', payload: { schemaVersion: 1, snapshots: {} } },
        { name: 'duplicate snapshot IDs', payload: { snapshots: [snapshot, { ...snapshot, name: 'Duplicate' }] } },
        { name: 'an unknown field', payload: { snapshots: [{ ...snapshot, extra: true }] } },
        {
            name: 'one malformed channel among valid data',
            payload: {
                snapshots: [
                    snapshot,
                    {
                        id: 'bridge',
                        name: 'Bridge',
                        createdAt: 2,
                        channels: [{ trackId: 'track-1', gain: 0.7, pan: 10, muted: false }],
                    },
                ],
            },
        },
    ])('rejects a present collection containing $name', ({ payload }) => {
        expect(isHydratableProjectData({ ...buildValidProjectData(), mixerSnapshots: payload })).toBe(false);
    });
});

describe('isHydratableProjectData', () => {
    it.each(['active MIDI', 'saved arrangement', 'inline clip'])(
        'rejects malformed %s expression before import',
        (route) => {
            const base = buildValidProjectData();
            const note = {
                id: 'expressive',
                pitch: 60,
                startBeat: 0,
                duration: 1,
                velocity: 100,
                expression: { pressure: { offsetBeats: 0.5, value: 90 } },
            };
            const midi = { notesByClipId: { 'clip-1': [note] }, ccByClipId: {}, pitchBendByClipId: {} };
            const clip = { ...validClip, type: 'midi', notes: [note] };
            let project: unknown;
            if (route === 'active MIDI') {
                project = { ...base, midi };
            } else if (route === 'saved arrangement') {
                project = { ...base, arrangements: [{ id: 'saved', name: 'Saved', midi }] };
            } else {
                project = { ...base, arrangement: { tracks: [{ ...validTrack, clips: [clip] }] } };
            }
            expect(isHydratableProjectData(project)).toBe(false);
        }
    );

    it.each([
        ['active MIDI', -1],
        ['active MIDI', 1.5],
        ['active MIDI', 'x'],
        ['active MIDI', null],
        ['active MIDI', undefined],
        ['saved arrangement', -1],
        ['inline clip', -1],
    ])('rejects a malformed %s note recording pass %j before import', (route, recordingPassIndex) => {
        const base = buildValidProjectData();
        const note = { id: 'recorded', pitch: 60, startBeat: 0, duration: 1, velocity: 100, recordingPassIndex };
        const midi = { notesByClipId: { 'clip-1': [note] }, ccByClipId: {}, pitchBendByClipId: {} };
        const clip = { ...validClip, type: 'midi', notes: [note] };
        let project: unknown;
        if (route === 'active MIDI') {
            project = { ...base, midi };
        } else if (route === 'saved arrangement') {
            project = { ...base, arrangements: [{ id: 'saved', name: 'Saved', midi }] };
        } else {
            project = { ...base, arrangement: { tracks: [{ ...validTrack, clips: [clip] }] } };
        }
        expect(isHydratableProjectData(project)).toBe(false);
    });

    it('accepts a recorded bend scoped to its channel and an older bend without a scope, and rejects any other scope', () => {
        const base = buildValidProjectData();
        const withBends = (bends: unknown[]) => ({
            ...base,
            midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: { 'clip-1': bends } },
        });

        expect(
            isHydratableProjectData(
                withBends([
                    { beat: 0, value: 4096, channel: 2, channelScoped: true },
                    { beat: 1, value: 0, channel: 0 },
                ])
            )
        ).toBe(true);
        expect(isHydratableProjectData(withBends([{ beat: 0, value: 4096, channel: 2, channelScoped: 'yes' }]))).toBe(
            false
        );
        expect(isHydratableProjectData(withBends([{ beat: 0, value: 4096, channel: 2, channelScoped: null }]))).toBe(
            false
        );
    });

    it('accepts boolean noteStartOnly on pitch bends and rejects non-boolean values', () => {
        const base = buildValidProjectData();
        const withBends = (bends: unknown[]) => ({
            ...base,
            midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: { 'clip-1': bends } },
        });

        expect(
            isHydratableProjectData(
                withBends([
                    { beat: 2, value: 0, channel: 0, noteStartOnly: true },
                    { beat: 2, value: 4096, channel: 1, channelScoped: true, noteStartOnly: false },
                ])
            )
        ).toBe(true);
        expect(isHydratableProjectData(withBends([{ beat: 2, value: 0, channel: 0, noteStartOnly: 'yes' }]))).toBe(
            false
        );
        expect(isHydratableProjectData(withBends([{ beat: 2, value: 0, channel: 0, noteStartOnly: null }]))).toBe(
            false
        );
    });

    it('accepts a note recorded in a later pass', () => {
        const base = buildValidProjectData();
        const note = { id: 'recorded', pitch: 60, startBeat: 0, duration: 1, velocity: 100, recordingPassIndex: 2 };
        const midi = { notesByClipId: { 'clip-1': [note] }, ccByClipId: {}, pitchBendByClipId: {} };
        expect(isHydratableProjectData({ ...base, midi })).toBe(true);
    });

    it('rejects an exclusive-end expression point while accepting legacy notes without expression', () => {
        const base = buildValidProjectData();
        const note = { id: 'expressive', pitch: 60, startBeat: 0, duration: 1, velocity: 100 };
        const midi = { notesByClipId: { 'clip-1': [note] }, ccByClipId: {}, pitchBendByClipId: {} };
        expect(isHydratableProjectData({ ...base, midi })).toBe(true);
        expect(
            isHydratableProjectData({
                ...base,
                midi: {
                    ...midi,
                    notesByClipId: {
                        'clip-1': [
                            {
                                ...note,
                                expression: {
                                    slide: [{ offsetBeats: 1, value: 64 }],
                                },
                            },
                        ],
                    },
                },
            })
        ).toBe(false);
    });
    it('accepts the minimal required shape', () => {
        expect(isHydratableProjectData(buildValidProjectData())).toBe(true);
    });

    it('validates optional renderSettings.printedLatencySeconds', () => {
        const withPrintedLatency = (printedLatencySeconds?: unknown, omit = false) => {
            const project = buildValidProjectData();
            const renderSettings: Record<string, unknown> = {
                sampleRate: 48000,
                bitDepth: 32,
                channelCount: 2,
                tailLengthSeconds: 1,
            };
            if (!omit) {
                renderSettings.printedLatencySeconds = printedLatencySeconds;
            }
            project.arrangement = {
                tracks: [{ ...validTrack, freezeState: { status: 'frozen', renderSettings } as never }],
            };
            return project;
        };

        expect(isHydratableProjectData(withPrintedLatency(undefined, true))).toBe(true);
        expect(isHydratableProjectData(withPrintedLatency(0))).toBe(true);
        expect(isHydratableProjectData(withPrintedLatency(0.006))).toBe(true);
        expect(isHydratableProjectData(withPrintedLatency(-0.001))).toBe(false);
        expect(isHydratableProjectData(withPrintedLatency(Number.NaN))).toBe(false);
        expect(isHydratableProjectData(withPrintedLatency('late'))).toBe(false);
    });

    it('accepts a native RFC-variant UUIDv4 project identity', () => {
        const project = buildValidProjectData();
        project.meta.projectId = '123e4567-e89b-42d3-a456-426614174000';

        expect(isHydratableProjectData(project)).toBe(true);
    });

    it.each([
        {
            name: 'missing identity',
            mutate: (project: HydratableProjectData) => {
                delete project.meta.projectId;
            },
        },
        {
            name: 'malformed identity',
            mutate: (project: HydratableProjectData) => {
                project.meta.projectId = 'not-a-uuid';
            },
        },
        {
            name: 'disallowed UUID variant',
            mutate: (project: HydratableProjectData) => {
                project.meta.projectId = '123e4567-e89b-42d3-7456-426614174000';
            },
        },
    ])('rejects version-2 project data with $name', ({ mutate }) => {
        const project = buildValidProjectData();
        mutate(project);

        expect(isHydratableProjectData(project)).toBe(false);
    });

    it('accepts a project with every optional section populated', () => {
        const data: HydratableProjectData = {
            ...buildValidProjectData(),
            transport: {
                tempo: 120,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                loopStart: 0,
                loopEnd: 8,
                isLooping: false,
                metronomeEnabled: false,
                metronomeVolume: 0.5,
                punchInEnabled: false,
                punchInBeat: 0,
                punchOutBeat: 0,
                countInEnabled: false,
                countInBars: 0,
                preRollEnabled: false,
                preRollBars: 0,
                masterGain: 1,
            },
            midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
            chordTrack: {
                enabled: true,
                events: [{ id: 'chord-1', beat: 0, root: 9, quality: 'minor', duration: 4 }],
            },
            automation: { lanes: [] },
            markers: [{ id: 'marker-1', beat: 0, name: 'Verse', color: '#000000' }],
            tempoMap: { changes: [{ beat: 0, tempo: 120, curve: 'instant' }] },
            timeSignatureMap: { changes: [{ beat: 0, numerator: 4, denominator: 4 }] },
            takeLanes: { lanes: [] },
            sidechainRoutes: [
                {
                    id: 'route-1',
                    sourceTrackId: 'track-1',
                    targetTrackId: 'track-1',
                    targetDeviceId: 'device-1',
                    targetParameterId: 'param-1',
                    gain: 1,
                },
            ],
            arrangements: [{ id: 'arrangement-1', name: 'Arrangement 1' }],
            activeArrangementId: 'arrangement-1',
            audioBuffers: {
                'buffer-1': { sampleRate: 44_100, numberOfChannels: 2, channelData: ['left-base64', 'right-base64'] },
            },
            adjustmentLayers: {
                layers: [
                    {
                        id: 'layer-1',
                        name: 'Layer 1',
                        effectType: 'eq',
                        parameters: [{ name: 'gain', value: 0, min: -12, max: 12, unit: 'db' }],
                        affectedTrackIds: ['track-1'],
                        insertionIndex: 0,
                        regions: [
                            { id: 'region-1', startBeat: 0, endBeat: 4, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 },
                        ],
                        enabled: true,
                        mix: 1,
                        color: '#ffffff',
                    },
                ],
            },
        };

        expect(isHydratableProjectData(data)).toBe(true);
    });

    it.each([
        ['null', null],
        ['a string', 'not-a-project'],
        ['an array', []],
        ['a number', 42],
        ['undefined', undefined],
    ] as const)('rejects %s as the top-level value', (_label, value) => {
        expect(isHydratableProjectData(value)).toBe(false);
    });

    it('rejects a non-integer version', () => {
        expect(isHydratableProjectData({ ...buildValidProjectData(), version: 1.5 })).toBe(false);
    });

    it('rejects a version outside the supported range', () => {
        expect(isHydratableProjectData({ ...buildValidProjectData(), version: 0 })).toBe(false);
        expect(isHydratableProjectData({ ...buildValidProjectData(), version: CURRENT_PROJECT_VERSION + 1 })).toBe(
            false
        );
    });

    it('rejects meta missing a required numeric field', () => {
        const metaMissingKeyRoot = {
            name: validMeta.name,
            createdAt: validMeta.createdAt,
            updatedAt: validMeta.updatedAt,
            scaleName: validMeta.scaleName,
            tuning: validMeta.tuning,
        };

        expect(isHydratableProjectData({ ...buildValidProjectData(), meta: metaMissingKeyRoot })).toBe(false);
    });

    it('rejects meta with a non-numeric tuning frequency', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                meta: { ...validMeta, tuning: { name: '12-TET', frequencies: [440, 'bad'] } },
            })
        ).toBe(false);
    });

    it('accepts legacy meta without panLawDb and valid panLawDb values, while rejecting invalid panLawDb', () => {
        expect(isHydratableProjectData({ ...buildValidProjectData(), meta: validMeta })).toBe(true);
        for (const panLawDb of [0, -3, -4.5, -6] as const) {
            const data = { ...buildValidProjectData(), meta: { ...validMeta, panLawDb } };
            expect(isHydratableProjectData(data)).toBe(true);
        }
        for (const bad of [-2, 3, '-3', null, Number.NaN]) {
            const data = { ...buildValidProjectData(), meta: { ...validMeta, panLawDb: bad } };
            expect(isHydratableProjectData(data)).toBe(false);
        }
    });

    it('rejects arrangement.tracks that is not an array', () => {
        expect(isHydratableProjectData({ ...buildValidProjectData(), arrangement: { tracks: {} } })).toBe(false);
    });

    it('rejects a track with an unknown kind', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                arrangement: { tracks: [{ ...validTrack, kind: 'video' }] },
            })
        ).toBe(false);
    });

    it('rejects a clip with an invalid type', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                arrangement: { tracks: [{ ...validTrack, clips: [{ ...validClip, type: 'video' }] }] },
            })
        ).toBe(false);
    });

    it('rejects a track alternative containing a malformed clip', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                arrangement: {
                    tracks: [
                        {
                            ...validTrack,
                            alternatives: [{ id: 'alt-1', name: 'Alt 1', clips: [{ ...validClip, gain: 'loud' }] }],
                        },
                    ],
                },
            })
        ).toBe(false);
    });

    it('rejects a transport section missing a required field', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                transport: { tempo: 120 },
            })
        ).toBe(false);
    });

    it('keeps the optional chord-track field backward compatible with version-1 snapshots', () => {
        const project = buildValidProjectData();
        project.version = 1;
        delete project.meta.projectId;

        expect(isHydratableProjectData(project)).toBe(true);
    });

    it.each([
        {
            name: 'an out-of-range root',
            events: [{ id: 'chord-1', beat: 0, root: 12, quality: 'minor', duration: 4 }],
        },
        {
            name: 'events out of beat order',
            events: [
                { id: 'chord-1', beat: 4, root: 9, quality: 'minor', duration: 4 },
                { id: 'chord-2', beat: 0, root: 0, quality: 'major', duration: 4 },
            ],
        },
        {
            name: 'an empty event ID',
            events: [{ id: '', beat: 0, root: 9, quality: 'minor', duration: 4 }],
        },
        {
            name: 'duplicate event IDs',
            events: [
                { id: 'chord-1', beat: 0, root: 9, quality: 'minor', duration: 4 },
                { id: 'chord-1', beat: 4, root: 0, quality: 'major', duration: 4 },
            ],
        },
    ])('rejects chord-track imports with $name', ({ events }) => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                chordTrack: { enabled: true, events },
            })
        ).toBe(false);
    });

    it('rejects an audio buffer whose channelData length does not match numberOfChannels', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                audioBuffers: {
                    'buffer-1': { sampleRate: 44_100, numberOfChannels: 2, channelData: ['only-one'] },
                },
            })
        ).toBe(false);
    });

    it('rejects embedded freeze ownership that disagrees with the project envelope', () => {
        const project = buildValidProjectData();
        project.arrangement = {
            tracks: [
                {
                    ...validTrack,
                    freezeState: { status: 'frozen', frozenBufferId: 'freeze-track-1' },
                },
            ],
        };
        const audioBuffer = {
            sampleRate: 44_100,
            numberOfChannels: 1,
            channelData: ['audio'],
        };

        expect(
            isHydratableProjectData({
                ...project,
                audioBuffers: {
                    'freeze-track-1': { ...audioBuffer, freezeProjectId: project.meta.createdAt },
                    'legacy-track-1': audioBuffer,
                },
            })
        ).toBe(true);

        expect(
            isHydratableProjectData({
                ...project,
                audioBuffers: {
                    'freeze-track-1': {
                        ...audioBuffer,
                        freezeProjectId: project.meta.createdAt + 1,
                    },
                },
            })
        ).toBe(false);
    });

    it('rejects freeze ownership on a buffer referenced only by an ordinary clip', () => {
        const project = buildValidProjectData();
        const bufferId = 'ordinary-buffer';

        expect(
            isHydratableProjectData({
                ...project,
                arrangement: {
                    tracks: [{ ...validTrack, clips: [{ ...validClip, bufferId }] }],
                },
                audioBuffers: {
                    [bufferId]: {
                        sampleRate: 44_100,
                        numberOfChannels: 1,
                        channelData: ['audio'],
                        freezeProjectId: project.meta.createdAt,
                    },
                },
            })
        ).toBe(false);
    });

    it('adopts saved loop PCM, preserves a missing owner, and rejects a present non-audio owner', () => {
        const project = buildValidProjectData();
        const bufferId = 'loop-pcm';
        const track = { ...validTrack, id: 'saved-loop-track', clips: [] };
        const loop = {
            id: 'saved-loop',
            trackId: track.id,
            row: 0,
            column: 1,
            lengthBeats: 4,
            audioBufferId: bufferId,
            layers: [{ id: bufferId, layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z', muted: false, volume: 1 }],
            volume: 1,
            quantize: false,
            fadeBeats: 0,
        };
        const stereo = { sampleRate: 48_000, numberOfChannels: 2, channelData: ['left', 'right'] };
        const arrangement = { id: 'saved-arrangement', name: 'Saved arrangement' };
        const snapshot = {
            ...project,
            arrangement: { tracks: [] },
            arrangements: [
                arrangement,
                {
                    ...arrangement,
                    id: 'with-loops',
                    tracks: {
                        tracks: [{ ...track, freezeState: { status: 'frozen', frozenBufferId: bufferId } }],
                        selectedTrackId: null,
                    },
                },
            ],
            loopStation: { slots: [loop] },
            audioBuffers: { [bufferId]: stereo },
        };

        expect(isHydratableProjectData(snapshot)).toBe(true);
        expect(
            isHydratableProjectData({
                ...snapshot,
                audioBuffers: { [bufferId]: { ...stereo, freezeProjectId: project.meta.createdAt } },
            })
        ).toBe(false);
        // A concurrently removed owner is preserved so the merged project can open with its committed PCM.
        expect(
            isHydratableProjectData({
                ...snapshot,
                loopStation: { slots: [{ ...loop, trackId: 'missing-track' }] },
            })
        ).toBe(true);
        // A present track with the loop's id but a non-audio kind is still not a valid loop owner.
        expect(
            isHydratableProjectData({
                ...snapshot,
                arrangements: [
                    { ...arrangement, tracks: { tracks: [{ ...track, kind: 'midi' }], selectedTrackId: null } },
                ],
            })
        ).toBe(false);
    });

    it('rejects freeze ownership when saved arrangements also reference the buffer as ordinary PCM', () => {
        const project = buildValidProjectData();
        const bufferId = 'mixed-buffer';

        expect(
            isHydratableProjectData({
                ...project,
                arrangement: {
                    tracks: [
                        {
                            ...validTrack,
                            clips: [],
                            freezeState: { status: 'frozen', frozenBufferId: bufferId },
                        },
                    ],
                },
                arrangements: [
                    {
                        id: 'saved-arrangement',
                        name: 'Saved arrangement',
                        tracks: {
                            tracks: [{ ...validTrack, clips: [{ ...validClip, bufferId }] }],
                            selectedTrackId: null,
                        },
                    },
                ],
                audioBuffers: {
                    [bufferId]: {
                        sampleRate: 44_100,
                        numberOfChannels: 1,
                        channelData: ['audio'],
                        freezeProjectId: project.meta.createdAt,
                    },
                },
            })
        ).toBe(false);
    });

    it('rejects owned freeze keys that encode a different project while preserving legacy ownership absence', () => {
        const project = buildValidProjectData();
        const bufferId = `freeze-project-${String(project.meta.createdAt + 1)}-track-1-123`;
        project.arrangement = {
            tracks: [
                {
                    ...validTrack,
                    clips: [],
                    freezeState: { status: 'frozen', frozenBufferId: bufferId },
                },
            ],
        };
        const audioBuffer = { sampleRate: 44_100, numberOfChannels: 1, channelData: ['audio'] };

        expect(
            isHydratableProjectData({
                ...project,
                audioBuffers: { [bufferId]: { ...audioBuffer, freezeProjectId: project.meta.createdAt } },
            })
        ).toBe(false);
        expect(isHydratableProjectData({ ...project, audioBuffers: { [bufferId]: audioBuffer } })).toBe(true);

        const matchingId = `freeze-project-${String(project.meta.createdAt)}-track-1-123`;
        project.arrangement.tracks[0]!.freezeState = { status: 'frozen', frozenBufferId: matchingId };
        expect(
            isHydratableProjectData({
                ...project,
                audioBuffers: { [matchingId]: { ...audioBuffer, freezeProjectId: project.meta.createdAt } },
            })
        ).toBe(true);
    });

    it('rejects an arrangement snapshot with a malformed selectedTrackId', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                arrangements: [
                    { id: 'arrangement-1', name: 'Arrangement 1', tracks: { tracks: [], selectedTrackId: 7 } },
                ],
            })
        ).toBe(false);
    });

    it('rejects adjustment layers with an unknown effect type', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                adjustmentLayers: {
                    layers: [
                        {
                            id: 'layer-1',
                            name: 'Layer 1',
                            effectType: 'distortion',
                            parameters: [],
                            affectedTrackIds: [],
                            insertionIndex: 0,
                            regions: [],
                            enabled: true,
                            mix: 1,
                            color: '#ffffff',
                        },
                    ],
                },
            })
        ).toBe(false);
    });

    it('admits a declared CLAP output and refuses malformed or null auxiliary return intent', () => {
        const clapAuxReturn = {
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'clap-instrument',
            direction: 'output',
            portId: 12,
            busId: 'return',
        };
        expect(isHydratableProjectData({ ...buildValidProjectData(), version: 2, clapAuxReturn })).toBe(true);
        const second = { ...clapAuxReturn, busId: 'return-b', portId: 81 };
        const pair = [clapAuxReturn, second];
        expect(isHydratableProjectData({ ...buildValidProjectData(), version: 3, clapAuxReturn: pair })).toBe(true);
        for (const version of [1, 2, 4]) {
            expect(isHydratableProjectData({ ...buildValidProjectData(), version, clapAuxReturn: pair })).toBe(false);
        }
        for (const invalid of [
            [clapAuxReturn],
            [clapAuxReturn, second, { ...second, busId: 'third-return', portId: 82 }],
            [clapAuxReturn, { ...second, busId: clapAuxReturn.busId }],
            [clapAuxReturn, { ...second, portId: clapAuxReturn.portId }],
            [clapAuxReturn, { ...second, deviceId: 'other-instance' }],
            [clapAuxReturn, { ...second, layoutWitness: '57' }],
        ]) {
            expect(isHydratableProjectData({ ...buildValidProjectData(), clapAuxReturn: invalid })).toBe(false);
        }
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                clapAuxReturn: { ...clapAuxReturn, direction: 'input' },
            })
        ).toBe(false);
        expect(isHydratableProjectData({ ...buildValidProjectData(), clapAuxReturn: null })).toBe(false);
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                clapAuxReturn: { ...clapAuxReturn, instanceId: 'synthetic-instance', layoutWitness: '57' },
            })
        ).toBe(false);
    });

    it('rejects sidechain routes missing a required string field or invalid tap', () => {
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                sidechainRoutes: [{ id: 'route-1', sourceTrackId: 'track-1', gain: 1 }],
            })
        ).toBe(false);
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                sidechainRoutes: [
                    {
                        id: 'route-1',
                        sourceTrackId: 'track-1',
                        targetTrackId: 'track-2',
                        targetDeviceId: 'device-1',
                        targetParameterId: 'param-1',
                        gain: 1,
                        tap: 'bogus',
                    },
                ],
            })
        ).toBe(false);
        expect(
            isHydratableProjectData({
                ...buildValidProjectData(),
                sidechainRoutes: [
                    {
                        id: 'route-1',
                        sourceTrackId: 'track-1',
                        targetTrackId: 'track-2',
                        targetDeviceId: 'device-1',
                        targetParameterId: 'param-1',
                        gain: 1,
                        tap: 'pre-fader',
                    },
                ],
            })
        ).toBe(true);
    });
});

describe.each(['top-level', 'saved arrangement'])('project take placement admission: %s', (route) => {
    const midiSource = {
        sourceClipId: validClip.id,
        rows: {
            notes: { present: true, value: [] },
            controlChanges: { present: true, value: [] },
            pitchBends: { present: true, value: [] },
        },
        sourceEntryBeat: 0,
        sourceEndBeat: 4,
        phaseHeadBeat: 0,
        passLengthBeats: 4,
    };

    function withPlacement(placement: Record<string, unknown>): unknown {
        const takeLanes = {
            lanes: [
                {
                    id: 'take-lane',
                    trackId: validTrack.id,
                    takes: [
                        {
                            id: 'selected-take',
                            clipId: validClip.id,
                            name: 'Selected',
                            startBeat: 0,
                            endBeat: 4,
                            selected: true,
                            ...placement,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected-take' }],
                },
            ],
        };
        const data = buildValidProjectData();
        if (route === 'top-level') {
            return { ...data, takeLanes };
        }
        return {
            ...data,
            arrangements: [
                { id: 'first', name: 'First' },
                { id: 'saved', name: 'Saved', takeLanes },
            ],
        };
    }

    it.each([
        {},
        { sourceOffsetBeats: 0 },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2 },
        { sourceOffsetBeats: 0, passAnchorSeconds: 0, passDepthSeconds: 0 },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2, passSourceEndSeconds: 3 },
        { sourceOffsetSeconds: 0 },
        {
            sourceOffsetBeats: 4,
            sourceOffsetSeconds: 0.5,
            passAnchorSeconds: -2,
            passDepthSeconds: 2,
            passSourceEndSeconds: 4,
            passOriginBeat: 0,
            passOriginSourceSeconds: -1,
        },
    ])('accepts legacy or complete placement %j', (placement) => {
        expect(isHydratableProjectData(withPlacement(placement))).toBe(true);
    });

    const frozenMidiPlacement = {
        sourceOffsetBeats: 4,
        passAnchorSeconds: -2,
        passDepthSeconds: 2,
        midiSource,
        recordingPassIndex: 1,
    };

    it('accepts a valid frozen MIDI source beside a complete audio placement', () => {
        expect(isHydratableProjectData(withPlacement(frozenMidiPlacement))).toBe(true);
    });

    it.each([
        { midiSource: { ...midiSource, sourceEndBeat: 0 } },
        // A frozen window longer than the pass it was cut from.
        { midiSource: { ...midiSource, sourceEndBeat: 8 } },
        { midiSource: undefined },
        { recordingPassIndex: -1 },
        { recordingPassIndex: undefined },
    ])('rejects a malformed present MIDI source or pass identity before hydration %j', (midiFields) => {
        expect(isHydratableProjectData(withPlacement({ ...frozenMidiPlacement, ...midiFields }))).toBe(false);
    });

    it.each([
        { sourceOffsetBeats: 0, passAnchorSeconds: 1 },
        { sourceOffsetBeats: 0, passDepthSeconds: 1 },
        { passAnchorSeconds: 1, passDepthSeconds: 1 },
        { sourceOffsetBeats: 0, passAnchorSeconds: 1, passDepthSeconds: -1 },
        { sourceOffsetBeats: 0, passAnchorSeconds: Number.NaN, passDepthSeconds: 1 },
        { sourceOffsetBeats: 0, passAnchorSeconds: 1, passDepthSeconds: Number.POSITIVE_INFINITY },
        { sourceOffsetBeats: 0, passAnchorSeconds: '1', passDepthSeconds: 1 },
        { sourceOffsetBeats: 0, passAnchorSeconds: 1, passDepthSeconds: null },
        { sourceOffsetSeconds: -1 },
        { sourceOffsetSeconds: Number.NaN },
        { sourceOffsetSeconds: Number.POSITIVE_INFINITY },
        { sourceOffsetSeconds: '1' },
        { sourceOffsetSeconds: null },
        { sourceOffsetSeconds: undefined },
        { passSourceEndSeconds: 4 },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2, passSourceEndSeconds: 2 },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2, passSourceEndSeconds: 1 },
        {
            sourceOffsetBeats: 4,
            passAnchorSeconds: -2,
            passDepthSeconds: 2,
            passSourceEndSeconds: Number.POSITIVE_INFINITY,
        },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2, passSourceEndSeconds: '4' },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2, passSourceEndSeconds: undefined },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2, passOriginBeat: 0 },
        { sourceOffsetBeats: 4, passAnchorSeconds: -2, passDepthSeconds: 2, passOriginSourceSeconds: 0 },
        {
            sourceOffsetBeats: 4,
            passAnchorSeconds: -2,
            passDepthSeconds: 2,
            passOriginBeat: Number.NaN,
            passOriginSourceSeconds: 0,
        },
        {
            sourceOffsetBeats: 4,
            passAnchorSeconds: -2,
            passDepthSeconds: 2,
            passOriginBeat: 0,
            passOriginSourceSeconds: Number.POSITIVE_INFINITY,
        },
        { passOriginBeat: 0, passOriginSourceSeconds: 0 },
        { sourceOffsetBeats: undefined },
        { sourceOffsetBeats: -1 },
        { sourceOffsetBeats: Number.NaN },
        { sourceOffsetBeats: Number.POSITIVE_INFINITY },
        { sourceOffsetBeats: '1' },
        { sourceOffsetBeats: 0, passAnchorSeconds: undefined, passDepthSeconds: undefined },
        { passSourceEndSeconds: 3 },
        { sourceOffsetBeats: 0, passSourceEndSeconds: 3 },
        { sourceOffsetBeats: 0, passAnchorSeconds: 0, passDepthSeconds: 2, passSourceEndSeconds: 2 },
        { sourceOffsetBeats: 0, passAnchorSeconds: 0, passDepthSeconds: 2, passSourceEndSeconds: 1 },
        { sourceOffsetBeats: 0, passAnchorSeconds: 0, passDepthSeconds: 2, passSourceEndSeconds: Number.NaN },
        {
            sourceOffsetBeats: 0,
            passAnchorSeconds: 0,
            passDepthSeconds: 2,
            passSourceEndSeconds: Number.POSITIVE_INFINITY,
        },
        { sourceOffsetBeats: 0, passAnchorSeconds: 0, passDepthSeconds: 2, passSourceEndSeconds: undefined },
    ])('rejects malformed placement before hydration %j', (placement) => {
        expect(isHydratableProjectData(withPlacement(placement))).toBe(false);
    });
});

describe.each(['top-level', 'active saved arrangement', 'inactive saved arrangement'])(
    'project take time range admission: %s',
    (route) => {
        function withTakeRange(startBeat: unknown, endBeat: unknown): unknown {
            const takeLanes = {
                lanes: [
                    {
                        id: 'take-lane',
                        trackId: validTrack.id,
                        takes: [
                            {
                                id: 'selected-take',
                                clipId: validClip.id,
                                name: 'Selected',
                                startBeat,
                                endBeat,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected-take' }],
                    },
                ],
            };
            const data = buildValidProjectData();
            if (route === 'top-level') {
                return { ...data, takeLanes };
            }
            if (route === 'active saved arrangement') {
                return {
                    ...data,
                    arrangements: [{ id: 'saved', name: 'Saved', takeLanes }],
                    activeArrangementId: 'saved',
                };
            }
            return {
                ...data,
                arrangements: [
                    { id: 'first', name: 'First' },
                    { id: 'saved', name: 'Saved', takeLanes },
                ],
                activeArrangementId: 'first',
            };
        }

        it.each([
            { startBeat: 0, endBeat: 4 },
            { startBeat: 2, endBeat: 2 },
            { startBeat: 0, endBeat: 0 },
        ])('accepts take range from $startBeat to $endBeat', ({ startBeat, endBeat }) => {
            expect(isHydratableProjectData(withTakeRange(startBeat, endBeat))).toBe(true);
        });

        it.each([
            { startBeat: -1, endBeat: 4 },
            { startBeat: 4, endBeat: 2 },
            { startBeat: 0, endBeat: -1 },
            { startBeat: -1, endBeat: -1 },
            { startBeat: Number.NaN, endBeat: 4 },
            { startBeat: 0, endBeat: Number.POSITIVE_INFINITY },
            { startBeat: 0, endBeat: Number.NEGATIVE_INFINITY },
            { startBeat: '0', endBeat: 4 },
        ])('rejects malformed take range from $startBeat to $endBeat before hydration', ({ startBeat, endBeat }) => {
            expect(isHydratableProjectData(withTakeRange(startBeat, endBeat))).toBe(false);
        });
    }
);

describe.each(['top-level', 'active saved arrangement', 'inactive saved arrangement'])(
    'project comp region time range admission: %s',
    (route) => {
        function withCompRegionRange(startBeat: unknown, endBeat: unknown): unknown {
            const takeLanes = {
                lanes: [
                    {
                        id: 'take-lane',
                        trackId: validTrack.id,
                        takes: [
                            {
                                id: 'selected-take',
                                clipId: validClip.id,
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
            const data = buildValidProjectData();
            if (route === 'top-level') {
                return { ...data, takeLanes };
            }
            if (route === 'active saved arrangement') {
                return {
                    ...data,
                    arrangements: [{ id: 'saved', name: 'Saved', takeLanes }],
                    activeArrangementId: 'saved',
                };
            }
            return {
                ...data,
                arrangements: [
                    { id: 'first', name: 'First' },
                    { id: 'saved', name: 'Saved', takeLanes },
                ],
                activeArrangementId: 'first',
            };
        }

        it.each([
            { startBeat: 0, endBeat: 2 },
            { startBeat: 2, endBeat: 2 },
            { startBeat: 0, endBeat: 0 },
        ])('accepts comp region range from $startBeat to $endBeat', ({ startBeat, endBeat }) => {
            expect(isHydratableProjectData(withCompRegionRange(startBeat, endBeat))).toBe(true);
        });

        it.each([
            { startBeat: -1, endBeat: 2 },
            { startBeat: 3, endBeat: 2 },
            { startBeat: 0, endBeat: -1 },
            { startBeat: -1, endBeat: -1 },
            { startBeat: Number.NaN, endBeat: 2 },
            { startBeat: 0, endBeat: Number.POSITIVE_INFINITY },
            { startBeat: 0, endBeat: Number.NEGATIVE_INFINITY },
            { startBeat: '0', endBeat: 2 },
        ])(
            'rejects malformed comp region range from $startBeat to $endBeat before hydration',
            ({ startBeat, endBeat }) => {
                expect(isHydratableProjectData(withCompRegionRange(startBeat, endBeat))).toBe(false);
            }
        );
    }
);
