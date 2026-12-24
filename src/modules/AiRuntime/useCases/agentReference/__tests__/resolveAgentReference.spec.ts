import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../models/ProjectContext';
import { resolveAgentReference, type ResolveAgentReferenceInput } from '../resolveAgentReference';
import { resolveCompleteClipReference } from '../resolveCompleteClipReference';

function createProjectState(): ProjectContext {
    const tracks = [
        { id: 'track-vocals', name: 'Vocals' },
        { id: 'track-bass', name: 'Bass' },
    ].map(({ id, name }) => ({
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read' as const,
        outputId: 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
    }));

    return {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 0,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 16,
        metronomeEnabled: false,
        metronomeVolume: 0.5,
        masterGain: 0.8,
        tracks,
        selectedTrackId: 'track-vocals',
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'mix',
        playheadPosition: 0,
    };
}

function resolveTrack(prompt: string, assertedId: string, project = createProjectState()) {
    return resolveAgentReference({ prompt, assertedId, capability: 'track', context: project });
}

function resolveRemovableTrack(prompt: string, assertedId: string, project = createProjectState()) {
    return resolveAgentReference({ prompt, assertedId, capability: 'removable-track', context: project });
}

function createClipProjectState(): ProjectContext {
    const project = createProjectState();
    const vocals = project.tracks[0];
    const bass = project.tracks[1];
    if (!vocals || !bass) {
        throw new Error('Expected track fixtures');
    }
    const intro = {
        id: 'clip-intro',
        name: 'Intro',
        type: 'audio' as const,
        startBeat: 0,
        endBeat: 8,
        gain: 1,
        locked: false,
        noteCount: 0,
    };
    const vocalsVerse = { ...intro, id: 'clip-vocals-verse', name: 'Verse', startBeat: 8, endBeat: 16 };
    const bassVerse = { ...intro, id: 'clip-bass-verse', name: 'Verse', startBeat: 16, endBeat: 24 };
    const locked = { ...intro, id: 'clip-locked', name: 'Locked', locked: true };
    const midi = { ...intro, id: 'clip-midi', name: 'Piano MIDI', type: 'midi' as const, noteCount: 4 };
    const emptyMidi = { ...midi, id: 'clip-empty-midi', name: 'Empty MIDI', noteCount: 0 };
    const lockedMidi = { ...midi, id: 'clip-locked-midi', name: 'Locked MIDI', locked: true };
    return {
        ...project,
        tracks: [
            { ...vocals, clipCount: 6, clips: [intro, vocalsVerse, locked, midi, emptyMidi, lockedMidi] },
            { ...bass, clipCount: 1, clips: [bassVerse] },
        ],
        selectedClipId: intro.id,
        selectedClipIds: [intro.id],
    };
}

function resolveClip(prompt: string, assertedId: string, project = createClipProjectState()) {
    return resolveAgentReference({ prompt, assertedId, capability: 'editable-clip', context: project });
}

function resolveCompleteClip(referenceText: string, assertedId: string, project = createClipProjectState()) {
    return resolveCompleteClipReference({
        prompt: `rename clip ${referenceText}`,
        referenceText,
        assertedId,
        capability: 'editable-clip',
        context: project,
    });
}

function resolveMidiClip(prompt: string, assertedId: string, project = createClipProjectState()) {
    return resolveAgentReference({ prompt, assertedId, capability: 'editable-midi-clip', context: project });
}

function resolveWritableMidiClip(prompt: string, assertedId: string, project = createClipProjectState()) {
    return resolveAgentReference({ prompt, assertedId, capability: 'writable-midi-clip', context: project });
}

function resolveAudioClip(prompt: string, assertedId: string, project = createClipProjectState()) {
    return resolveAgentReference({ prompt, assertedId, capability: 'editable-audio-clip', context: project });
}

function createAutomationProjectState(): ProjectContext {
    return {
        ...createProjectState(),
        automationLanes: [
            {
                id: 'lane-vocals-gain',
                trackId: 'track-vocals',
                parameterId: 'gain',
                name: 'Gain',
                enabled: true,
                minValue: 0,
                maxValue: 1,
                points: [],
            },
            {
                id: 'lane-vocals-pan',
                trackId: 'track-vocals',
                parameterId: 'pan',
                name: 'Pan',
                enabled: true,
                minValue: -1,
                maxValue: 1,
                points: [],
            },
            {
                id: 'lane-bass-gain',
                trackId: 'track-bass',
                parameterId: 'gain',
                name: 'Gain',
                enabled: false,
                minValue: 0,
                maxValue: 1,
                points: [],
            },
        ],
    };
}

function resolveAutomationLane(prompt: string, assertedId: string, project = createAutomationProjectState()) {
    return resolveAgentReference({ prompt, assertedId, capability: 'automation-lane', context: project });
}

const TIER_CONFIDENCE = {
    'literal-id': 1,
    'exact-name': 0.9,
    selection: 0.85,
    'owner-qualified': 0.8,
} as const;

type TierEvidence = keyof typeof TIER_CONFIDENCE;

/** Expected ranked candidate; `evidence` is listed strongest first, as the resolver reports it. */
function referenceCandidate(id: string, name: string, ...evidence: readonly TierEvidence[]) {
    return {
        id,
        name,
        confidence: Math.max(...evidence.map((entry) => TIER_CONFIDENCE[entry])),
        evidence,
    };
}

function resolvedTo(id: string, name: string, ...evidence: readonly TierEvidence[]) {
    const bound = referenceCandidate(id, name, ...evidence);
    return {
        status: 'resolved',
        id,
        evidence: evidence[0],
        confidence: bound.confidence,
        candidates: [bound],
    };
}

function rejectedWith(reason: string, candidates: readonly ReturnType<typeof referenceCandidate>[] = []) {
    return { status: 'rejected', reason, candidates };
}

describe('resolveAgentReference', () => {
    it('requires a rename source reference to consume its complete text', () => {
        const project = createClipProjectState();
        const vocals = project.tracks[0]!;
        const roadToNowhere = {
            ...vocals.clips[0]!,
            id: 'clip-road-to-nowhere',
            name: 'Road to Nowhere',
            startBeat: 48,
            endBeat: 56,
        };
        const context = {
            ...project,
            tracks: [
                { ...vocals, clipCount: vocals.clipCount + 1, clips: [...vocals.clips, roadToNowhere] },
                ...project.tracks.slice(1),
            ],
        };

        expect(resolveCompleteClip('Intro', 'clip-intro', context)).toEqual(
            resolvedTo('clip-intro', 'Intro', 'exact-name')
        );
        expect(resolveCompleteClip('clip-intro', 'clip-intro', context)).toEqual(
            resolvedTo('clip-intro', 'Intro', 'literal-id')
        );
        expect(resolveCompleteClip('Intro to Road', 'clip-intro', context)).toEqual(
            rejectedWith('ungrounded-target', [referenceCandidate('clip-intro', 'Intro', 'exact-name')])
        );
        expect(resolveCompleteClip('Road to Nowhere', roadToNowhere.id, context)).toEqual(
            resolvedTo('clip-road-to-nowhere', 'Road to Nowhere', 'exact-name')
        );
        expect(resolveCompleteClip('"Road to Nowhere"', roadToNowhere.id, context)).toEqual(
            resolvedTo('clip-road-to-nowhere', 'Road to Nowhere', 'exact-name')
        );
        expect(resolveCompleteClip('selected clip', 'clip-intro', context)).toEqual(
            resolvedTo('clip-intro', 'Intro', 'selection')
        );
    });

    it('consumes an exact owner qualification while retaining duplicate-name ambiguity', () => {
        expect(resolveCompleteClip('Verse on Vocals', 'clip-vocals-verse')).toEqual(
            resolvedTo('clip-vocals-verse', 'Verse', 'exact-name', 'owner-qualified')
        );
        expect(resolveCompleteClip('Verse on Bass', 'clip-bass-verse')).toEqual(
            resolvedTo('clip-bass-verse', 'Verse', 'exact-name', 'owner-qualified')
        );
        expect(resolveCompleteClip('Verse on track-vocals', 'clip-vocals-verse')).toEqual(
            resolvedTo('clip-vocals-verse', 'Verse', 'exact-name', 'owner-qualified')
        );
        expect(resolveCompleteClip('Verse', 'clip-vocals-verse')).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it.each([
        {
            reference: 'selected midi clip',
            assertedId: 'clip-midi',
            selectedId: 'clip-midi',
            expected: resolvedTo('clip-midi', 'Piano MIDI', 'selection'),
        },
        {
            reference: 'selected midi clip',
            assertedId: 'clip-empty-midi',
            selectedId: 'clip-empty-midi',
            expected: resolvedTo('clip-empty-midi', 'Empty MIDI', 'selection'),
        },
        {
            reference: 'selected audio clip',
            assertedId: 'clip-intro',
            selectedId: 'clip-intro',
            expected: resolvedTo('clip-intro', 'Intro', 'selection'),
        },
        {
            reference: 'selected clip "Lead"',
            assertedId: 'clip-intro',
            selectedId: 'clip-intro',
            expected: rejectedWith('ungrounded-target', [referenceCandidate('clip-intro', 'Intro', 'selection')]),
        },
        {
            reference: '"Lead"',
            assertedId: 'clip-lead',
            selectedId: 'clip-intro',
            expected: resolvedTo('clip-lead', 'Lead', 'exact-name'),
        },
    ])('accounts for the complete reference $reference', ({ reference, assertedId, selectedId, expected }) => {
        const project = createClipProjectState();
        const vocals = project.tracks[0]!;
        const lead = {
            ...vocals.clips[0]!,
            id: 'clip-lead',
            name: 'Lead',
            startBeat: 48,
            endBeat: 56,
        };
        const withLead = {
            ...project,
            tracks: [
                { ...vocals, clipCount: vocals.clipCount + 1, clips: [...vocals.clips, lead] },
                ...project.tracks.slice(1),
            ],
        };
        const context = {
            ...withLead,
            selectedClipId: selectedId,
            selectedClipIds: [selectedId],
        };

        expect(resolveCompleteClip(reference, assertedId, context)).toEqual(expected);
    });

    it.each([
        { reference: 'selected midi clip', selectedId: 'clip-intro', selectedType: 'audio' },
        { reference: 'selected audio clip', selectedId: 'clip-midi', selectedType: 'midi' },
    ])('rejects $reference when the selected clip is $selectedType', ({ reference, selectedId, selectedType }) => {
        const context = {
            ...createClipProjectState(),
            selectedClipId: selectedId,
            selectedClipIds: [selectedId],
        };
        const selectedClip = context.tracks.flatMap((track) => track.clips).find((clip) => clip.id === selectedId);
        expect(selectedClip?.type).toBe(selectedType);

        expect(resolveCompleteClip(reference, selectedId, context).status).toBe('rejected');
    });

    it('treats a quoted media-selection phrase as an exact clip name', () => {
        const project = createClipProjectState();
        const vocals = project.tracks[0]!;
        const literalClip = { ...vocals.clips[0]!, id: 'clip-literal-midi', name: 'selected midi clip' };
        const context = {
            ...project,
            tracks: [
                { ...vocals, clipCount: vocals.clipCount + 1, clips: [...vocals.clips, literalClip] },
                ...project.tracks.slice(1),
            ],
        };
        expect(literalClip.type).toBe('audio');
        expect(context.selectedClipIds).toEqual(['clip-intro']);

        expect(resolveCompleteClip('"selected midi clip"', literalClip.id, context)).toEqual(
            resolvedTo('clip-literal-midi', 'selected midi clip', 'exact-name')
        );
    });

    it('grounds devices from canonical descriptors instead of mutable display names', () => {
        const project = createProjectState();
        const bass = project.tracks.find((track) => track.id === 'track-bass');
        if (!bass) {
            throw new Error('Expected Bass track fixture');
        }
        bass.devices = [
            { id: 'device-eq', name: 'Low Cut', type: 'builtin-eq', bypassed: false },
            { id: 'device-saturator', name: 'EQ', type: 'builtin-saturator', bypassed: false },
        ];
        project.availableDeviceTypes = [
            { id: 'builtin-eq', name: 'EQ' },
            { id: 'builtin-saturator', name: 'Saturator' },
        ];

        expect(
            resolveAgentReference({
                prompt: 'insert Compressor after EQ',
                assertedId: 'device-eq',
                capability: 'device',
                context: project,
                dependencyId: bass.id,
            })
        ).toEqual(resolvedTo('device-eq', 'EQ', 'exact-name'));
        expect(
            resolveAgentReference({
                prompt: 'insert Compressor after EQ',
                assertedId: 'device-saturator',
                capability: 'device',
                context: project,
                dependencyId: bass.id,
            })
        ).toEqual(rejectedWith('asserted-target-mismatch', [referenceCandidate('device-eq', 'EQ', 'exact-name')]));
    });

    it('limits sidechain device grounding to supported devices on the owning track', () => {
        const project = createProjectState();
        const bass = project.tracks.find((track) => track.id === 'track-bass');
        if (!bass) {
            throw new Error('Expected Bass track fixture');
        }
        bass.devices = [
            {
                id: 'device-sidechain',
                name: 'Mutable Sidechain Name',
                type: 'builtin-sidechain-compressor',
                bypassed: false,
            },
            { id: 'device-eq', name: 'Sidechain Compressor', type: 'builtin-eq', bypassed: false },
        ];
        const vocals = project.tracks.find((track) => track.id === 'track-vocals');
        if (!vocals) {
            throw new Error('Expected Vocals track fixture');
        }
        vocals.devices = [
            {
                id: 'device-vocals-sidechain',
                name: 'Sidechain Compressor',
                type: 'builtin-sidechain-compressor',
                bypassed: false,
            },
        ];
        project.availableDeviceTypes = [
            { id: 'builtin-sidechain-compressor', name: 'Sidechain Compressor' },
            { id: 'builtin-eq', name: 'Sidechain Compressor' },
        ];

        expect(
            resolveAgentReference({
                prompt: 'route into Sidechain Compressor on Bass',
                assertedId: 'device-sidechain',
                capability: 'sidechain-capable-device',
                context: project,
                dependencyId: bass.id,
            })
        ).toEqual(resolvedTo('device-sidechain', 'Sidechain Compressor', 'exact-name', 'owner-qualified'));
        expect(
            resolveAgentReference({
                prompt: 'route into Sidechain Compressor on Bass',
                assertedId: 'device-eq',
                capability: 'sidechain-capable-device',
                context: project,
                dependencyId: bass.id,
            })
        ).toEqual(
            rejectedWith('asserted-target-mismatch', [
                referenceCandidate('device-sidechain', 'Sidechain Compressor', 'exact-name', 'owner-qualified'),
            ])
        );
        expect(
            resolveAgentReference({
                prompt: 'route into Sidechain Compressor on Bass',
                assertedId: 'device-vocals-sidechain',
                capability: 'sidechain-capable-device',
                context: project,
                dependencyId: bass.id,
            })
        ).toEqual(
            rejectedWith('asserted-target-mismatch', [
                referenceCandidate('device-sidechain', 'Sidechain Compressor', 'exact-name', 'owner-qualified'),
            ])
        );
    });

    it('resolves unique exact names and explicit selection language', () => {
        expect(resolveTrack('mute Vocals', 'track-vocals')).toEqual(resolvedTo('track-vocals', 'Vocals', 'exact-name'));
        expect(resolveTrack('mute the selected track', 'track-vocals')).toEqual(
            resolvedTo('track-vocals', 'Vocals', 'selection')
        );
    });

    it('treats quoted reserved track references as literal names', () => {
        const project = createProjectState();
        const bass = project.tracks[1];
        if (!bass) {
            throw new Error('Expected Bass track fixture');
        }
        project.tracks = [...project.tracks, { ...bass, id: 'track-literal-selected', name: 'Selected Track' }];

        expect(resolveTrack('mute selected track', 'track-vocals', project)).toEqual(
            resolvedTo('track-vocals', 'Vocals', 'selection')
        );
        expect(resolveTrack('mute "Selected Track"', 'track-literal-selected', project)).toEqual(
            resolvedTo('track-literal-selected', 'Selected Track', 'exact-name')
        );
        expect(resolveTrack('mute “Selected Track”', 'track-literal-selected', project)).toEqual(
            resolvedTo('track-literal-selected', 'Selected Track', 'exact-name')
        );
    });

    it('grounds an accent-insensitive exact display name', () => {
        const project = createProjectState();
        project.tracks = [{ ...project.tracks[0]!, id: 'track-cafe', name: 'Café' }];

        expect(resolveTrack('mute Cafe', 'track-cafe', project)).toEqual(
            resolvedTo('track-cafe', 'Café', 'exact-name')
        );
    });

    it('applies capability kind filtering before target evidence is accepted', () => {
        const project = createProjectState();
        project.tracks = [
            ...project.tracks,
            { ...project.tracks[0]!, id: 'track-vca', name: 'VCA', kind: 'vca' },
            { ...project.tracks[0]!, id: 'track-bus', name: 'Bus', kind: 'bus' },
        ];

        expect(
            resolveAgentReference({
                prompt: 'arm VCA',
                assertedId: 'track-vca',
                capability: 'armable-track',
                context: project,
            })
        ).toMatchObject({ status: 'rejected', reason: 'ungrounded-target' });
        expect(
            resolveAgentReference({
                prompt: 'route to Bus',
                assertedId: 'track-bus',
                capability: 'output',
                context: project,
            })
        ).toEqual(resolvedTo('track-bus', 'Bus', 'exact-name'));
    });

    it('excludes Master before removable-track evidence can make another track ambiguous', () => {
        const project = createProjectState();
        const fixtureTrack = project.tracks[0];
        if (!fixtureTrack) {
            throw new Error('Expected track fixture');
        }
        const master = {
            ...fixtureTrack,
            id: 'master',
            name: 'Master',
            kind: 'master' as const,
            outputId: 'hw_out',
        };
        const busNamedMaster = {
            ...fixtureTrack,
            id: 'bus-master-name',
            name: 'Master',
            kind: 'bus' as const,
        };
        project.tracks = [...project.tracks, master, busNamedMaster];

        expect(
            resolveAgentReference({
                prompt: 'delete Master',
                assertedId: busNamedMaster.id,
                capability: 'removable-track',
                context: project,
            })
        ).toEqual(resolvedTo('bus-master-name', 'Master', 'exact-name'));
    });

    it('drops a literal master id nested in a longer exact track name, keeping a bare master reference', () => {
        const project = createProjectState();
        const fixtureTrack = project.tracks[0];
        if (!fixtureTrack) {
            throw new Error('Expected track fixture');
        }
        const master = {
            ...fixtureTrack,
            id: 'master',
            name: 'Master',
            kind: 'master' as const,
            outputId: 'hw_out',
        };
        const masterVox = { ...fixtureTrack, id: 'track-master-vox', name: 'Master Vox' };
        const masteringBus = { ...fixtureTrack, id: 'track-mastering-bus', name: 'Mastering Bus' };
        const masterVoxContext = { ...project, tracks: [masterVox, master], selectedTrackId: masterVox.id };

        expect(resolveTrack('mute Master Vox', 'track-master-vox', masterVoxContext)).toEqual(
            resolvedTo('track-master-vox', 'Master Vox', 'exact-name')
        );
        expect(resolveTrack('mute Master Vox', 'master', masterVoxContext)).toEqual(
            rejectedWith('asserted-target-mismatch', [
                referenceCandidate('track-master-vox', 'Master Vox', 'exact-name'),
            ])
        );
        expect(resolveTrack('mute master', 'master', masterVoxContext)).toEqual(
            resolvedTo('master', 'Master', 'literal-id')
        );
        expect(resolveTrack('mute Master Vox and the master', 'track-master-vox', masterVoxContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Master Vox and the master', 'master', masterVoxContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(
            resolveTrack('mute Mastering Bus', 'track-mastering-bus', {
                ...project,
                tracks: [masteringBus, master],
            })
        ).toEqual(resolvedTo('track-mastering-bus', 'Mastering Bus', 'exact-name'));
    });

    it('keeps a bare master id ambiguous when a master-named track only matches sentence material', () => {
        const project = createProjectState();
        const fixtureTrack = project.tracks[0];
        if (!fixtureTrack) {
            throw new Error('Expected track fixture');
        }
        const master = {
            ...fixtureTrack,
            id: 'master',
            name: 'Master',
            kind: 'master' as const,
            outputId: 'hw_out',
        };
        const masterTwo = { ...fixtureTrack, id: 'track-master-2', name: 'Master 2' };
        const masterDown = { ...fixtureTrack, id: 'track-master-down', name: 'Master Down' };
        const masterDrums = { ...fixtureTrack, id: 'track-master-drums', name: 'Master Drums' };
        const masterTwoContext = { ...project, tracks: [masterTwo, master] };
        const masterDownContext = { ...project, tracks: [masterDown, master] };
        const masterDrumsContext = { ...project, tracks: [masterDrums, master] };

        expect(resolveTrack('turn the master 2 dB down', 'master', masterTwoContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('turn the master 2 dB down', 'track-master-2', masterTwoContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('turn the master down 2 dB', 'master', masterDownContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        // With no Drums track the comma joins Master Drums, so the id and that name stay ambiguous.
        for (const assertedId of ['master', 'track-master-drums']) {
            expect(resolveTrack('mute master, drums', assertedId, masterDrumsContext)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['track-master-drums', 'master'],
            });
        }
        // Beside a Drums track the comma lists another item, so "master, drums" never states Master Drums.
        const drums = { ...fixtureTrack, id: 'track-drums-listed', name: 'Drums' };
        const listedContext = { ...project, tracks: [masterDrums, master, drums] };
        for (const assertedId of ['master', 'track-master-drums', 'track-drums-listed']) {
            expect(resolveTrack('mute master, drums', assertedId, listedContext)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['master', 'track-drums-listed'],
            });
        }
    });

    it.each([
        { name: 'Master-Vox', prompt: 'mute Master-Vox', id: 'track-master-vox' },
        { name: "Master's Choir", prompt: "mute Master's Choir", id: 'track-masters-choir' },
        { name: 'Master/Vox', prompt: 'mute Master/Vox', id: 'track-master-slash-vox' },
    ])('resolves $name beside the master channel through its name punctuation', ({ name, prompt, id }) => {
        const project = createProjectState();
        const fixtureTrack = project.tracks[0];
        if (!fixtureTrack) {
            throw new Error('Expected track fixture');
        }
        const master = {
            ...fixtureTrack,
            id: 'master',
            name: 'Master',
            kind: 'master' as const,
            outputId: 'hw_out',
        };
        const punctuated = { ...fixtureTrack, id, name };

        expect(resolveTrack(prompt, id, { ...project, tracks: [punctuated, master] })).toEqual(
            resolvedTo(id, name, 'exact-name')
        );
    });

    it('keeps the master id alive when a master-qualifier noun completes a matching track name', () => {
        const project = createProjectState();
        const fixtureTrack = project.tracks[0];
        if (!fixtureTrack) {
            throw new Error('Expected track fixture');
        }
        const master = {
            ...fixtureTrack,
            id: 'master',
            name: 'Master',
            kind: 'master' as const,
            outputId: 'hw_out',
        };
        const masterChannel = { ...fixtureTrack, id: 'track-master-channel', name: 'Master Channel' };
        const masterChannelContext = { ...project, tracks: [masterChannel, master] };

        expect(resolveTrack('mute the master channel', 'master', masterChannelContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute the master channel', 'track-master-channel', masterChannelContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('rejects ambiguous names, mismatched assertions, and incidental substrings', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const ambiguousContext = {
            ...projectState,
            tracks: [...projectState.tracks, { ...firstTrack, id: 'track-vocals-double' }],
        };
        const overlappingContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-lead', name: 'Lead' },
                { ...firstTrack, id: 'track-lead-vox', name: 'Lead Vox' },
            ],
        };

        expect(resolveTrack('mute Vocals', 'track-vocals', ambiguousContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Vocals', 'track-bass', projectState)).toEqual(
            rejectedWith('asserted-target-mismatch', [referenceCandidate('track-vocals', 'Vocals', 'exact-name')])
        );
        expect(resolveTrack('mute Vocals Bass', 'track-vocals', projectState)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Lead Vox', 'track-lead', overlappingContext)).toEqual(
            rejectedWith('asserted-target-mismatch', [referenceCandidate('track-lead-vox', 'Lead Vox', 'exact-name')])
        );
        expect(resolveTrack('mute Lead Vox', 'track-lead-vox', overlappingContext)).toEqual(
            resolvedTo('track-lead-vox', 'Lead Vox', 'exact-name')
        );
        expect(resolveTrack('adjust the embassy', 'track-bass', projectState)).toEqual(
            rejectedWith('ungrounded-target')
        );
    });

    it('resolves a literal track id when a duplicate name is a token of that id', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const duplicateNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-guitar', name: 'Guitar' },
                { ...firstTrack, id: 'track-guitar-2', name: 'Guitar' },
            ],
        };

        expect(resolveTrack('delete track-guitar', 'track-guitar', duplicateNameContext)).toEqual(
            resolvedTo('track-guitar', 'Guitar', 'literal-id')
        );
        expect(resolveTrack('delete Guitar', 'track-guitar', duplicateNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('keeps an independent name mention ambiguous next to a literal id that contains that name token', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const independentNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-guitar', name: 'Bass' },
                { ...firstTrack, id: 'track-keys', name: 'Guitar' },
            ],
        };

        expect(resolveTrack('delete Guitar and track-guitar', 'track-guitar', independentNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Guitar and track-guitar', 'track-keys', independentNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Guitar', 'track-keys', independentNameContext)).toEqual(
            resolvedTo('track-keys', 'Guitar', 'exact-name')
        );
    });

    it('keeps an accented exact name ambiguous next to a hyphenated literal id that contains the folded name', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const accentedNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-cafe', name: 'Bass' },
                { ...firstTrack, id: 'track-keys', name: 'Café' },
            ],
        };

        expect(resolveTrack('delete Café and track-cafe', 'track-cafe', accentedNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Café and track-cafe', 'track-keys', accentedNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Cafe and track-cafe', 'track-cafe', accentedNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Cafe and track-cafe', 'track-keys', accentedNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('keeps an ASCII exact name ambiguous next to a hyphenated literal id when the prompt token is accented', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const asciiNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-cafe', name: 'Bass' },
                { ...firstTrack, id: 'track-keys', name: 'Cafe' },
            ],
        };

        expect(resolveTrack('delete Café and track-cafe', 'track-cafe', asciiNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Café and track-cafe', 'track-keys', asciiNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Cafe and track-cafe', 'track-cafe', asciiNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Cafe and track-cafe', 'track-keys', asciiNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Café', 'track-keys', asciiNameContext)).toEqual(
            resolvedTo('track-keys', 'Cafe', 'exact-name')
        );
        expect(resolveTrack('mute Café and track-cafe', 'track-cafe', asciiNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Café and track-cafe', 'track-keys', asciiNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('solo Café and track-cafe', 'track-cafe', asciiNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('keeps Guitar and a hyphenated track-lead-guitar id ambiguous when both are cited', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const nestedNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-lead-guitar', name: 'Rhythm' },
                { ...firstTrack, id: 'track-keys', name: 'Guitar' },
            ],
        };

        expect(
            resolveTrack('delete Guitar and track-lead-guitar', 'track-lead-guitar', nestedNameContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('delete Guitar and track-lead-guitar', 'track-keys', nestedNameContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('keeps a spaced nested name and a hyphenated literal id ambiguous when both are cited', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const spacedNestedNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-lead-guitar', name: 'Rhythm' },
                { ...firstTrack, id: 'track-aux', name: 'Lead Guitar' },
            ],
        };

        expect(
            resolveTrack('delete Lead Guitar and track-lead-guitar', 'track-lead-guitar', spacedNestedNameContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(
            resolveTrack('delete Lead Guitar and track-lead-guitar', 'track-aux', spacedNestedNameContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('reads a name across a slash the name lacks unless the slash lists two other tracks', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const slashNestedNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-lead-guitar', name: 'Rhythm' },
                { ...firstTrack, id: 'track-aux', name: 'Lead Guitar' },
            ],
        };

        // No Lead track is named before the slash, so "Lead/Guitar" states Lead Guitar beside the id,
        // with or without a Guitar track past it.
        for (const assertedId of ['track-lead-guitar', 'track-aux']) {
            expect(
                resolveTrack('delete Lead/Guitar and track-lead-guitar', assertedId, slashNestedNameContext)
            ).toMatchObject({ status: 'rejected', reason: 'ambiguous-target' });
        }
        const guitar = { ...firstTrack, id: 'track-guitar', name: 'Guitar' };
        const guitarContext = { ...slashNestedNameContext, tracks: [...slashNestedNameContext.tracks, guitar] };
        expect(
            resolveTrack('delete Lead/Guitar and track-lead-guitar', 'track-lead-guitar', guitarContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
            candidateIds: ['track-lead-guitar', 'track-aux'],
        });
        // Beside Lead and Guitar tracks the slash lists the two, so it never states Lead Guitar.
        const lead = { ...firstTrack, id: 'track-lead', name: 'Lead' };
        const listedContext = { ...slashNestedNameContext, tracks: [...slashNestedNameContext.tracks, lead, guitar] };
        expect(
            resolveTrack('delete Lead/Guitar and track-lead-guitar', 'track-lead-guitar', listedContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
            candidateIds: ['track-lead-guitar', 'track-lead', 'track-guitar'],
        });
    });

    it('does not resolve a hyphenated id from a whitespace-separated kind and name', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const loneHyphenatedIdContext = {
            ...projectState,
            tracks: [{ ...firstTrack, id: 'track-guitar', name: 'Bass' }],
        };

        expect(resolveTrack('mute track Guitar', 'track-guitar', loneHyphenatedIdContext)).toEqual(
            rejectedWith('ungrounded-target')
        );
    });

    it('does not treat a whitespace-separated kind and name as a hyphenated literal id', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const spacedKindNameContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-guitar', name: 'Bass' },
                { ...firstTrack, id: 'track-keys', name: 'Guitar' },
            ],
        };
        const spacedLeadGuitarContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-lead-guitar', name: 'Rhythm' },
                { ...firstTrack, id: 'track-keys', name: 'Guitar' },
                { ...firstTrack, id: 'track-aux', name: 'Lead Guitar' },
            ],
        };

        expect(resolveTrack('mute track Guitar', 'track-guitar', spacedKindNameContext)).toEqual(
            rejectedWith('asserted-target-mismatch', [referenceCandidate('track-keys', 'Guitar', 'exact-name')])
        );
        expect(resolveTrack('mute track Guitar', 'track-keys', spacedKindNameContext)).toEqual(
            resolvedTo('track-keys', 'Guitar', 'exact-name')
        );
        expect(resolveTrack('delete the track Lead Guitar', 'track-lead-guitar', spacedLeadGuitarContext)).toEqual(
            rejectedWith('asserted-target-mismatch', [referenceCandidate('track-aux', 'Lead Guitar', 'exact-name')])
        );
        expect(resolveTrack('delete the track Lead Guitar', 'track-aux', spacedLeadGuitarContext)).toEqual(
            resolvedTo('track-aux', 'Lead Guitar', 'exact-name')
        );
    });

    it('does not treat list punctuation as collapsing a name into a hyphenated literal id', () => {
        const projectState = createProjectState();
        const firstTrack = projectState.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a track fixture');
        }
        const punctuationContext = {
            ...projectState,
            tracks: [
                { ...firstTrack, id: 'track-lead-guitar', name: 'Rhythm' },
                { ...firstTrack, id: 'track-keys', name: 'Guitar' },
            ],
        };

        expect(
            resolveRemovableTrack('delete track-lead-guitar / Guitar', 'track-lead-guitar', punctuationContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(
            resolveRemovableTrack('delete track-lead-guitar / Guitar', 'track-keys', punctuationContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(
            resolveRemovableTrack('delete track-lead-guitar, Guitar', 'track-lead-guitar', punctuationContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(
            resolveRemovableTrack('delete track-lead-guitar, Guitar', 'track-keys', punctuationContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(
            resolveRemovableTrack('delete Guitar and track-lead-guitar', 'track-lead-guitar', punctuationContext)
        ).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('lets a literal track ID take precedence over an overlapping display name without hiding another target', () => {
        const project = createProjectState();
        const guitar = {
            ...project.tracks[0]!,
            id: 'track-guitar',
            name: 'Track Guitar',
        };
        const overlappingName = {
            ...project.tracks[0]!,
            id: 'track-guitar-two',
            name: 'Track Guitar',
        };
        const guitarist = {
            ...project.tracks[0]!,
            id: 'track-guitarist',
            name: 'Track Guitarist',
        };
        const namedGuitar = {
            ...project.tracks[0]!,
            id: 'track-guitar-name',
            name: 'Guitar',
        };
        const context = { ...project, tracks: [guitar, overlappingName, guitarist, namedGuitar] };

        expect(resolveTrack('mute track-guitar', guitar.id, context)).toEqual(
            resolvedTo('track-guitar', 'Track Guitar', 'literal-id')
        );
        expect(resolveTrack('mute track-guitar and Track Guitar', guitar.id, context)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Track Guitar', guitar.id, context)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute track-guitarist and Guitar', guitarist.id, context)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute track-guitar plus Guitar', guitar.id, context)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('grounds dotted-I literal IDs with symmetric Unicode reference spans', () => {
        const project = createProjectState();
        const dottedI = {
            ...project.tracks[0]!,
            id: 'track-İ',
            name: 'İzmir',
        };

        expect(resolveTrack('mute track-i', dottedI.id, { ...project, tracks: [dottedI] })).toEqual(
            resolvedTo('track-İ', 'İzmir', 'literal-id')
        );
    });

    it('does not ground literal IDs embedded in astral Unicode letters', () => {
        const project = createProjectState();
        const guitar = {
            ...project.tracks[0]!,
            id: 'track-guitar',
            name: 'Bass',
        };
        const context = { ...project, tracks: [guitar] };

        for (const prompt of ['mute 𐐀track-guitar', 'mute track-guitar𐐀']) {
            expect(resolveTrack(prompt, guitar.id, context), prompt).toEqual(rejectedWith('ungrounded-target'));
        }
    });

    it('resolves editable clips by literal ID, unique exact name, and one explicit selection', () => {
        expect(resolveClip('trim clip-intro start to beat 2', 'clip-intro')).toEqual(
            resolvedTo('clip-intro', 'Intro', 'literal-id')
        );
        expect(resolveClip('rename Intro to Opening', 'clip-intro')).toEqual(
            resolvedTo('clip-intro', 'Intro', 'exact-name')
        );
        expect(resolveClip('nudge the selected clip by 2 beats', 'clip-intro')).toEqual(
            resolvedTo('clip-intro', 'Intro', 'selection')
        );
    });

    it('treats quoted reserved clip references as literal names without masking apostrophes', () => {
        const project = createClipProjectState();
        const track = project.tracks[0];
        if (!track) {
            throw new Error('Expected Vocals track fixture');
        }
        const literalSelectedClip = {
            ...track.clips[0]!,
            id: 'clip-literal-selected',
            name: 'Selected Clip',
            startBeat: 24,
            endBeat: 32,
        };
        const apostropheClip = {
            ...track.clips[0]!,
            id: 'clip-drummer-cut',
            name: "Drummer's Cut",
            startBeat: 32,
            endBeat: 40,
        };
        const curlyApostropheClip = {
            ...track.clips[0]!,
            id: 'clip-curly-selected',
            name: 'Drummer’s Selected Clip',
            startBeat: 40,
            endBeat: 48,
        };
        project.tracks = [
            {
                ...track,
                clipCount: track.clipCount + 3,
                clips: [...track.clips, literalSelectedClip, apostropheClip, curlyApostropheClip],
            },
            ...project.tracks.slice(1),
        ];

        expect(resolveClip('rename selected clip', 'clip-intro', project)).toEqual(
            resolvedTo('clip-intro', 'Intro', 'selection')
        );
        expect(resolveClip('rename "Selected Clip"', literalSelectedClip.id, project)).toEqual(
            resolvedTo('clip-literal-selected', 'Selected Clip', 'exact-name')
        );
        expect(resolveClip("rename Drummer's Cut", apostropheClip.id, project)).toEqual(
            resolvedTo('clip-drummer-cut', "Drummer's Cut", 'exact-name')
        );
        expect(resolveClip('rename ‘Drummer’s Selected Clip’ to Bridge Solo', curlyApostropheClip.id, project)).toEqual(
            resolvedTo('clip-curly-selected', 'Drummer’s Selected Clip', 'exact-name')
        );
        expect(resolveClip('rename ‘Drummer’s Selected Clip’ to Bridge Solo', 'clip-intro', project)).toMatchObject({
            status: 'rejected',
            reason: 'asserted-target-mismatch',
        });
    });

    it('uses an exact track qualifier to disambiguate duplicate clip names', () => {
        expect(resolveClip('rename Verse on Vocals to Lead Verse', 'clip-vocals-verse')).toEqual(
            resolvedTo('clip-vocals-verse', 'Verse', 'exact-name', 'owner-qualified')
        );
        expect(resolveClip('rename Verse on Bass to Bass Verse', 'clip-bass-verse')).toEqual(
            resolvedTo('clip-bass-verse', 'Verse', 'exact-name', 'owner-qualified')
        );
        expect(resolveClip('rename Verse to Lead Verse', 'clip-vocals-verse')).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('rejects multi-selection and locked clip edit targets', () => {
        const project = createClipProjectState();
        const multiSelection = {
            ...project,
            selectedClipId: 'clip-intro',
            selectedClipIds: ['clip-intro', 'clip-vocals-verse'],
        };

        expect(resolveClip('nudge the selected clip by 2 beats', 'clip-intro', multiSelection)).toMatchObject({
            status: 'rejected',
        });
        expect(resolveClip('rename Locked to Open', 'clip-locked', project)).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
    });

    it('resolves only unlocked non-empty MIDI clips for note transforms', () => {
        const project = createClipProjectState();
        const bass = project.tracks[1];
        if (!bass) {
            throw new Error('Expected bass fixture');
        }
        const ambiguousContext = {
            ...project,
            tracks: project.tracks.map((track) =>
                track.id === bass.id
                    ? {
                          ...track,
                          clips: [
                              ...track.clips,
                              {
                                  ...project.tracks[0]!.clips[0]!,
                                  id: 'clip-audio-piano',
                                  name: 'Piano MIDI',
                              },
                          ],
                      }
                    : track
            ),
        };

        expect(resolveMidiClip('quantize notes in Piano MIDI', 'clip-midi')).toEqual(
            resolvedTo('clip-midi', 'Piano MIDI', 'exact-name')
        );
        expect(resolveMidiClip('quantize notes in Intro', 'clip-intro')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
        expect(resolveMidiClip('quantize notes in Empty MIDI', 'clip-empty-midi')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
        expect(resolveMidiClip('transpose notes in Locked MIDI', 'clip-locked-midi')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
        expect(resolveMidiClip('quantize notes in Piano MIDI', 'clip-midi', ambiguousContext)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('admits empty unlocked MIDI clips but rejects locked MIDI and audio clips for note writes', () => {
        expect(resolveWritableMidiClip('add notes in Empty MIDI', 'clip-empty-midi')).toEqual(
            resolvedTo('clip-empty-midi', 'Empty MIDI', 'exact-name')
        );
        expect(resolveWritableMidiClip('add notes in Locked MIDI', 'clip-locked-midi')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
        expect(resolveWritableMidiClip('add notes in Intro', 'clip-intro')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
        const project = createClipProjectState();
        expect(
            resolveWritableMidiClip('add notes in Empty MIDI', 'clip-empty-midi', {
                ...project,
                tracks: project.tracks.map((track) =>
                    track.id === 'track-vocals' ? { ...track, frozen: true } : track
                ),
            })
        ).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
    });

    it('resolves only unlocked audio clips for audio processing', () => {
        expect(resolveAudioClip('normalize the Intro clip', 'clip-intro')).toEqual(
            resolvedTo('clip-intro', 'Intro', 'exact-name')
        );
        expect(resolveAudioClip('normalize the Piano MIDI clip', 'clip-midi')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
        expect(resolveAudioClip('normalize the Locked clip', 'clip-locked')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });

        const project = createClipProjectState();
        const modeCollision = {
            ...project,
            tracks: project.tracks.map((track, trackIndex) => ({
                ...track,
                clips: trackIndex === 0 ? [{ ...track.clips[0]!, id: 'clip-lufs', name: 'LUFS' }] : [],
            })),
            selectedClipId: null,
            selectedClipIds: [],
        };
        expect(resolveAudioClip('normalize to -14 LUFS', 'clip-lufs', modeCollision)).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
    });

    it('scopes duplicate automation-lane names by their owner track', () => {
        expect(resolveAutomationLane('disable Gain automation on Vocals', 'lane-vocals-gain')).toEqual(
            resolvedTo('lane-vocals-gain', 'Gain', 'exact-name', 'owner-qualified')
        );
        expect(resolveAutomationLane('enable Gain automation on Bass', 'lane-bass-gain')).toEqual(
            resolvedTo('lane-bass-gain', 'Gain', 'exact-name', 'owner-qualified')
        );
        expect(resolveAutomationLane('disable Gain automation', 'lane-vocals-gain')).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('supports literal lane IDs and selected-track owner scoping without inventing a lane selection', () => {
        expect(resolveAutomationLane('disable lane-vocals-gain', 'lane-vocals-gain')).toEqual(
            resolvedTo('lane-vocals-gain', 'Gain', 'literal-id')
        );
        expect(resolveAutomationLane('disable Pan automation on the selected track', 'lane-vocals-pan')).toEqual(
            resolvedTo('lane-vocals-pan', 'Pan', 'exact-name')
        );
        expect(resolveAutomationLane('disable automation on the selected track', 'lane-vocals-gain')).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
    });

    it('resolves adjustment layers only from immutable project-context candidates', () => {
        const project = {
            ...createProjectState(),
            adjustmentLayers: [
                {
                    id: 'layer-bass-air',
                    name: 'Bass Air',
                    effectType: 'eq' as const,
                    parameters: [],
                    affectedTrackIds: ['track-bass'],
                    insertionIndex: 0,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#ffffff',
                },
            ],
        };

        expect(
            resolveAgentReference({
                prompt: 'add a region to Bass Air',
                assertedId: 'layer-bass-air',
                capability: 'adjustment-layer',
                context: project,
            })
        ).toEqual(resolvedTo('layer-bass-air', 'Bass Air', 'exact-name'));
        expect(
            resolveAgentReference({
                prompt: 'add a region to Bass Air',
                assertedId: 'layer-from-store-only',
                capability: 'adjustment-layer',
                context: project,
            })
        ).toEqual(
            rejectedWith('asserted-target-mismatch', [referenceCandidate('layer-bass-air', 'Bass Air', 'exact-name')])
        );
    });
});

describe('ranked candidates and effect gating', () => {
    const FUZZY_CONFIDENCE_FACTOR = 0.7;

    function createRankingProjectState(): ProjectContext {
        const project = createProjectState();
        const template = project.tracks[0]!;
        return {
            ...project,
            tracks: [
                { ...template, id: 'track-drums', name: 'Drums' },
                { ...template, id: 'track-drum-bus', name: 'Drum Bus' },
                { ...template, id: 'track-bass', name: 'Bass' },
                { ...template, id: 'track-lead-vocal', name: 'Lead Vocal' },
            ],
            selectedTrackId: 'track-bass',
        };
    }

    function resolveRanked(
        prompt: string,
        assertedId: string,
        capability: ResolveAgentReferenceInput['capability'],
        risk?: ResolveAgentReferenceInput['risk']
    ) {
        return resolveAgentReference({
            prompt,
            assertedId,
            capability,
            context: createRankingProjectState(),
            risk,
        });
    }

    function fuzzyCandidate(id: string, name: string, similarity: number) {
        return { id, name, confidence: similarity * FUZZY_CONFIDENCE_FACTOR, evidence: ['fuzzy-name'] };
    }

    it('binds an approximate track name when the requested effect is bounded and reversible', () => {
        const misspelled = resolveRanked('mute the drms', 'track-drums', 'track', 'bounded-reversible');

        expect(misspelled).toEqual({
            status: 'resolved',
            id: 'track-drums',
            evidence: 'fuzzy-name',
            confidence: 0.8 * FUZZY_CONFIDENCE_FACTOR,
            candidates: [fuzzyCandidate('track-drums', 'Drums', 0.8)],
        });
        expect(misspelled.status === 'resolved' && misspelled.confidence < 0.75).toBe(true);
        expect(resolveRanked('mute the drum', 'track-drums', 'track', 'bounded-reversible')).toEqual({
            status: 'resolved',
            id: 'track-drums',
            evidence: 'fuzzy-name',
            confidence: 0.8 * FUZZY_CONFIDENCE_FACTOR,
            candidates: [fuzzyCandidate('track-drums', 'Drums', 0.8)],
        });
    });

    it('refuses an approximate name for a destructive effect and asks for an explicit preview', () => {
        const declared = resolveRanked('delete the drms', 'track-drums', 'removable-track', 'destructive-reversible');
        const undeclared = resolveRanked('delete the drms', 'track-drums', 'removable-track');

        const expected = {
            status: 'rejected',
            reason: 'low-confidence-target',
            requirement: 'explicit-preview',
            candidates: [fuzzyCandidate('track-drums', 'Drums', 0.8)],
        };
        expect(declared).toEqual(expected);
        expect(undeclared).toEqual(expected);
    });

    it('ranks several approximate readings by confidence and refuses to choose between them', () => {
        const rankedCandidates = [
            fuzzyCandidate('track-drum-bus', 'Drum Bus', 0.875),
            fuzzyCandidate('track-drums', 'Drums', 0.8),
        ];
        const expected = {
            status: 'rejected',
            reason: 'low-confidence-target',
            requirement: 'clarification',
            candidates: rankedCandidates,
        };

        expect(resolveRanked('mute the drum bys', 'track-drum-bus', 'track', 'bounded-reversible')).toEqual(expected);
        expect(rankedCandidates[0]!.confidence).toBeGreaterThan(rankedCandidates[1]!.confidence);
        expect(
            resolveRanked('delete the drum bys', 'track-drum-bus', 'removable-track', 'destructive-reversible')
        ).toEqual(expected);
    });

    it('refuses a gated approximate reading that clears the fuzzy floor but not the binding floor', () => {
        const project = createRankingProjectState();
        const withoutTheCloserName = {
            ...project,
            tracks: project.tracks.filter((track) => track.id !== 'track-drums'),
        };

        const refused = resolveAgentReference({
            prompt: 'delete the drum bys',
            assertedId: 'track-drum-bus',
            capability: 'removable-track',
            context: withoutTheCloserName,
            risk: 'destructive-reversible',
        });

        expect(refused).toEqual({
            status: 'rejected',
            reason: 'low-confidence-target',
            requirement: 'explicit-preview',
            candidates: [fuzzyCandidate('track-drum-bus', 'Drum Bus', 0.875)],
        });
        // The single reading is strong enough to rank and still too weak to act on unasked.
        expect(refused.candidates[0]!.confidence).toBeGreaterThan(0.6);
        expect(refused.candidates[0]!.confidence).toBeLessThan(0.75);
    });

    it('keeps an owner-qualified candidate on its approximate reading', () => {
        const clipProject = createClipProjectState();
        const template = clipProject.tracks[0]!;
        const chorus = { ...template.clips[0]!, id: 'clip-chorus-one', name: 'Chorus 1' };
        const project: ProjectContext = {
            ...clipProject,
            tracks: [{ ...template, id: 'track-drums', name: 'Drums', clipCount: 1, clips: [chorus] }],
            selectedClipId: null,
            selectedClipIds: [],
        };

        expect(
            resolveAgentReference({
                prompt: 'mute the clip Chorus 2 on Drums',
                assertedId: 'clip-chorus-one',
                capability: 'clip',
                context: project,
                risk: 'bounded-reversible',
            })
        ).toEqual({
            status: 'resolved',
            id: 'clip-chorus-one',
            evidence: 'fuzzy-name',
            confidence: 0.875 * FUZZY_CONFIDENCE_FACTOR,
            candidates: [fuzzyCandidate('clip-chorus-one', 'Chorus 1', 0.875)],
        });
    });

    it('leaves an exact name and an explicit selection ungated by the requested effect', () => {
        expect(resolveRanked('mute Drums', 'track-drums', 'track', 'destructive-reversible')).toEqual(
            resolvedTo('track-drums', 'Drums', 'exact-name')
        );
        expect(resolveRanked('mute the selected track', 'track-bass', 'track', 'destructive-reversible')).toEqual(
            resolvedTo('track-bass', 'Bass', 'selection')
        );
    });

    it('lists every evidence that admitted a candidate, strongest first', () => {
        expect(resolveRanked('mute the selected track Bass', 'track-bass', 'track', 'bounded-reversible')).toEqual(
            resolvedTo('track-bass', 'Bass', 'exact-name', 'selection')
        );
    });

    it('reports no candidates when the prompt names nothing in the project', () => {
        expect(resolveRanked('mute the xylophone', 'track-drums', 'track', 'bounded-reversible')).toEqual(
            rejectedWith('ungrounded-target')
        );
    });
});

function namedTracksProject(tracks: readonly { id: string; name: string }[]): ProjectContext {
    const project = createProjectState();
    const template = project.tracks[0]!;
    return {
        ...project,
        tracks: tracks.map(({ id, name }) => ({ ...template, id, name })),
        selectedTrackId: null,
    };
}

function tracksNamed(names: readonly string[]): ProjectContext {
    return namedTracksProject(names.map((name, index) => ({ id: `track-named-${index}`, name })));
}

function trackIdNamed(project: ProjectContext, name: string): string {
    return project.tracks.find((track) => track.name === name)!.id;
}

describe('sibling names the prompt states as closely as each other', () => {
    it.each([
        ['can you mute Lead?', 'Lead', 'Lead?'],
        ['Mute Pad. Then solo Drums', 'Pad', 'Pad.'],
        ['Mute Pad!', 'Pad', 'Pad!'],
        ['mute Gtr.', 'Gtr', 'Gtr.'],
        ['mute Pad... and then Bass', 'Pad', 'Pad...'],
        ['mute Synth 1.', 'Synth 1', 'Synth 1.'],
        ['can you mute Lead?!', 'Lead', 'Lead?'],
        ['mute Pad.)', 'Pad', 'Pad.'],
        ['mute Pad!!', 'Pad', 'Pad!'],
        ['mute Pad?)', 'Pad', 'Pad?'],
        ['mute Pad)', 'Pad', 'Pad)'],
        ['please mute Lead?"', 'Lead', 'Lead?'],
        ['mute Pad.”', 'Pad', 'Pad.'],
        ['mute Lead!? ok', 'Lead', 'Lead!'],
        ['mute Pad...please', 'Pad', 'Pad...'],
        ['mute Synth+', 'Synth', 'Synth+'],
    ])('keeps "%s" ambiguous between %s and %s', (prompt, bare, punctuated) => {
        const project = tracksNamed([bare, punctuated]);
        const siblingIds = [trackIdNamed(project, bare), trackIdNamed(project, punctuated)];

        for (const assertedId of siblingIds) {
            expect(resolveTrack(prompt, assertedId, project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: siblingIds,
            });
        }
    });

    it.each([
        ['mute Kick (In)', ['Kick In', 'Kick (In)'], 'Kick (In)'],
        ['mute Synth #1', ['Synth 1', 'Synth #1'], 'Synth #1'],
        ['mute Vox.Dbl', ['Vox Dbl', 'Vox.Dbl'], 'Vox.Dbl'],
        ['mute Vox Dbl', ['Vox Dbl', 'Vox.Dbl'], 'Vox Dbl'],
        ['mute Cafe', ['Café', 'Cafe'], 'Cafe'],
        ['mute café', ['Café', 'Cafe'], 'Café'],
        ['mute Kick-In', ['Kick-In', 'Kick In', 'Kick (In)'], 'Kick-In'],
        ['mute Kick In', ['Kick-In', 'Kick In', 'Kick (In)'], 'Kick In'],
        ['mute Kick (In)', ['Kick-In', 'Kick In', 'Kick (In)'], 'Kick (In)'],
        ['mute fine', ['ﬁne', 'fine'], 'fine'],
    ])('resolves "%s" among %j to the name it types, %s', (prompt, names, typed) => {
        const project = tracksNamed(names);
        const typedId = trackIdNamed(project, typed);

        expect(resolveTrack(prompt, typedId, project)).toEqual(resolvedTo(typedId, typed, 'exact-name'));
    });

    it('keeps "mute Café and Cafe" ambiguous when each sibling is typed', () => {
        const project = tracksNamed(['Café', 'Cafe']);

        expect(resolveTrack('mute Café and Cafe', trackIdNamed(project, 'Café'), project)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
        expect(resolveTrack('mute Café and Cafe', trackIdNamed(project, 'Cafe'), project)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
        });
    });

    it('keeps the literal id "mute Bass!!" states ahead of the name Bass! that reads no further', () => {
        const project = createProjectState();
        const template = project.tracks[0]!;
        const context: ProjectContext = {
            ...project,
            tracks: [
                { ...template, id: 'bass', name: 'Low' },
                { ...template, id: 'zz', name: 'Bass!' },
            ],
            selectedTrackId: null,
        };

        expect(resolveTrack('mute Bass!!', 'bass', context)).toEqual(resolvedTo('bass', 'Low', 'literal-id'));
        expect(resolveTrack('mute Bass!!', 'zz', context)).toEqual(
            rejectedWith('asserted-target-mismatch', [referenceCandidate('bass', 'Low', 'literal-id')])
        );
    });

    it.each([
        'mute Bass & Drums',
        'mute Bass + Drums',
        'mute Bass/Drums',
        'mute Bass; Drums',
        'mute Bass.\nDrums',
        'mute Bass\tDrums',
    ])('never reads Bass Drums across the list punctuation of "%s"', (prompt) => {
        const project = tracksNamed(['Bass', 'Drums', 'Bass Drums']);
        const listedIds = [trackIdNamed(project, 'Bass'), trackIdNamed(project, 'Drums')];

        for (const assertedId of [...listedIds, trackIdNamed(project, 'Bass Drums')]) {
            expect(resolveTrack(prompt, assertedId, project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: listedIds,
            });
        }
    });

    it.each([
        ['mute lo-fi keys', 'Lo-Fi Keys'],
        ['mute Lo-Fi Keys', 'Lo-Fi Keys'],
        ['mute Drums - Room', 'Drums - Room'],
        ['mute Drums\tRoom', 'Drums\tRoom'],
    ])(
        'keeps "%s" whole as %s when the spaced dash or tab is the name\'s own, beside its sibling names',
        (prompt, name) => {
            const project = tracksNamed([name, 'Lo', 'Drums', 'Room', 'Keys']);
            const id = trackIdNamed(project, name);

            expect(resolveTrack(prompt, id, project)).toEqual(resolvedTo(id, name, 'exact-name'));
        }
    );

    it.each([
        ['mute hi hat', 'Hi-Hat'],
        ['mute hi_hat', 'Hi-Hat'],
        ['mute Kick In', 'Kick (In)'],
        ['mute Guitar L/R', 'Guitar L/R'],
        ['mute Bass & Drums', 'Bass & Drums'],
    ])('reads "%s" as %s across the separator the name itself has', (prompt, name) => {
        const project = tracksNamed([name, 'Bass', 'Drums']);
        const id = trackIdNamed(project, name);

        expect(resolveTrack(prompt, id, project)).toEqual(resolvedTo(id, name, 'exact-name'));
    });

    it.each([
        ['mute kick-2', ['Kick', 'Kick 2'], 'Kick 2'],
        ['mute drums-bus', ['Drums', 'Drums Bus'], 'Drums Bus'],
        ['mute drums/bus', ['Drums', 'Drums Bus'], 'Drums Bus'],
        ['mute vocals–lead', ['Vocals Lead', 'Vocals'], 'Vocals Lead'],
        ['mute mid-side', ['Mid/Side', 'Mid', 'Side'], 'Mid/Side'],
        ['mute hi-hat', ['Hi Hat', 'Snare'], 'Hi Hat'],
        ['mute Hi/Hat', ['Hi Hat', 'Snare'], 'Hi Hat'],
        ['mute kick-in', ['Kick (In)', 'Kick', 'Kick Out'], 'Kick (In)'],
        ['mute kick (out)', ['Kick (In)', 'Kick', 'Kick Out'], 'Kick Out'],
        ['mute master-take', ['Master/Take', 'Snare'], 'Master/Take'],
        ['mute R&B-Keys', ['R&B Keys', 'Keys'], 'R&B Keys'],
        ["mute Rock-'n'-Roll", ["Rock 'n' Roll", 'Roll'], "Rock 'n' Roll"],
        ['mute Bob`s Bass', ["Bob's Bass", 'Bass'], "Bob's Bass"],
        ['mute Bob′s Bass', ["Bob's Bass", 'Bass'], "Bob's Bass"],
    ])('reads "%s" among %j as %s across a dash, or punctuation no other name follows', (prompt, names, picked) => {
        const project = tracksNamed(names);
        const pickedId = trackIdNamed(project, picked);

        expect(resolveTrack(prompt, pickedId, project)).toEqual(resolvedTo(pickedId, picked, 'exact-name'));
        for (const sibling of names.filter((name) => name !== picked)) {
            expect(resolveTrack(prompt, trackIdNamed(project, sibling), project)).toMatchObject({
                status: 'rejected',
                reason: 'asserted-target-mismatch',
            });
        }
    });

    // A sibling name starting past the punctuation lists it only when the words before it name another
    // track too: with no Bass track, "bass/guitar" is Bass Guitar however a Guitar track follows.
    it.each([
        ['mute bass/guitar', ['Bass Guitar', 'Guitar', 'Keys'], 'Bass Guitar'],
        ['mute "bass/guitar"', ['Bass Guitar', 'Guitar', 'Keys'], 'Bass Guitar'],
        ['mute the Bass/Guitar track', ['Bass Guitar', 'Guitar', 'Keys'], 'Bass Guitar'],
        ['mute Bass+Guitar', ['Bass Guitar', 'Guitar', 'Keys'], 'Bass Guitar'],
        ['mute Bass.Guitar', ['Bass Guitar', 'Guitar', 'Keys'], 'Bass Guitar'],
        ['mute Bass: Guitar', ['Bass Guitar', 'Guitar', 'Keys'], 'Bass Guitar'],
        ['mute Bass (Guitar)', ['Bass Guitar', 'Guitar', 'Keys'], 'Bass Guitar'],
        ['mute Lead/Vox', ['Lead Vox', 'Vox'], 'Lead Vox'],
        ['mute Lead, Vox', ['Lead Vox', 'Vox'], 'Lead Vox'],
        ['mute lead & vox', ['Lead Vox', 'Vox'], 'Lead Vox'],
        ['mute Hi/Hat', ['Hi Hat', 'Hat'], 'Hi Hat'],
        ['mute drums, overhead', ['Drums Overhead', 'Overhead'], 'Drums Overhead'],
    ])('reads "%s" among %j as %s, whose words before the punctuation name no other track', (prompt, names, picked) => {
        const project = tracksNamed(names);
        const pickedId = trackIdNamed(project, picked);

        expect(resolveTrack(prompt, pickedId, project)).toEqual(resolvedTo(pickedId, picked, 'exact-name'));
        for (const sibling of names.filter((name) => name !== picked)) {
            expect(resolveTrack(prompt, trackIdNamed(project, sibling), project)).toMatchObject({
                status: 'rejected',
                reason: 'asserted-target-mismatch',
            });
        }
    });

    it('reads "mute master/take" as Master Take beside the master track, whose id it reaches past', () => {
        const project = createProjectState();
        const template = project.tracks[0]!;
        const context: ProjectContext = {
            ...project,
            tracks: [
                { ...template, id: 'master-take', name: 'Master Take' },
                { ...template, id: 'master', name: 'Master', kind: 'master' },
            ],
            selectedTrackId: null,
        };

        expect(resolveTrack('mute master/take', 'master-take', context)).toEqual(
            resolvedTo('master-take', 'Master Take', 'exact-name')
        );
        expect(resolveTrack('mute master/take', 'master', context)).toMatchObject({
            status: 'rejected',
            reason: 'asserted-target-mismatch',
        });
    });

    it.each(['ΟΔΟΣ', 'οδος'])('resolves "mute ΟΔΟΣ" to the exact name %s despite its final sigma', (name) => {
        const project = tracksNamed([name, 'Bass']);
        const id = trackIdNamed(project, name);

        expect(resolveTrack('mute ΟΔΟΣ', id, project)).toEqual(resolvedTo(id, name, 'exact-name'));
    });

    // The okina (U+02BB), the modifier apostrophe (U+02BC) and the modifier prime (U+02B9) are letters
    // that the text reads as an apostrophe, so the name must read them the same way.
    it.each(['Oʻahu', 'Мʼята', 'Oʼahu', 'Oʹahu'])('resolves "mute %s" to the exact name it types', (name) => {
        const project = tracksNamed([name, 'Bass']);
        const id = trackIdNamed(project, name);

        expect(resolveTrack(`mute ${name}`, id, project)).toEqual(resolvedTo(id, name, 'exact-name'));
    });

    it.each([
        ["mute O'ahu", 'Oʻahu'],
        ["mute O'ahu", 'Oʼahu'],
        ["mute O'ahu", 'Oʹahu'],
        ['mute Oʻahu', "O'ahu"],
        ['mute Oʼahu', "O'ahu"],
        ['mute Oʹahu', "O'ahu"],
    ])('resolves "%s" to %s across the apostrophe each types differently', (prompt, name) => {
        const project = tracksNamed([name, 'Bass']);
        const id = trackIdNamed(project, name);

        expect(resolveTrack(prompt, id, project)).toEqual(resolvedTo(id, name, 'exact-name'));
    });

    it.each(['mute Bob’s Bass', 'mute Bob‘s Bass', 'mute Bob`s Bass', 'mute Bob′s Bass'])(
        'reads "%s" as Bob\'s Bass beside the Bob and Bass tracks it names across the apostrophe',
        (prompt) => {
            const project = tracksNamed(["Bob's Bass", 'Bob', 'Bass']);
            const pickedId = trackIdNamed(project, "Bob's Bass");

            expect(resolveTrack(prompt, pickedId, project)).toEqual(resolvedTo(pickedId, "Bob's Bass", 'exact-name'));
            for (const sibling of ['Bob', 'Bass']) {
                expect(resolveTrack(prompt, trackIdNamed(project, sibling), project)).toMatchObject({
                    status: 'rejected',
                    reason: 'asserted-target-mismatch',
                });
            }
        }
    );

    // A sibling on each side of the apostrophe makes the mismatched joint read as a list, so only the folded
    // apostrophe keeps D'Angelo whole: "Bob's" has no sibling starting past its apostrophe, so it cannot.
    it.each(['mute D’Angelo', 'mute D‘Angelo', 'mute D`Angelo', 'mute D′Angelo'])(
        'reads "%s" as D\'Angelo beside the D and Angelo tracks it splits into',
        (prompt) => {
            const project = tracksNamed(["D'Angelo", 'D', 'Angelo']);
            const pickedId = trackIdNamed(project, "D'Angelo");

            expect(resolveTrack(prompt, pickedId, project)).toEqual(resolvedTo(pickedId, "D'Angelo", 'exact-name'));
            for (const sibling of ['D', 'Angelo']) {
                expect(resolveTrack(prompt, trackIdNamed(project, sibling), project)).toMatchObject({
                    status: 'rejected',
                    reason: 'asserted-target-mismatch',
                });
            }
        }
    );

    it.each(['mute Oʻahu and Other', 'mute Oʻahu Other'])(
        'keeps "%s" ambiguous between the two tracks it names',
        (prompt) => {
            const project = tracksNamed(['Oʻahu', 'Other']);
            const namedIds = [trackIdNamed(project, 'Oʻahu'), trackIdNamed(project, 'Other')];

            for (const assertedId of namedIds) {
                expect(resolveTrack(prompt, assertedId, project)).toMatchObject({
                    status: 'rejected',
                    reason: 'ambiguous-target',
                    candidateIds: namedIds,
                });
            }
        }
    );

    it('never reads Bass Drum across the comma of "mute Bass, Drum Bus" beside a Drum Bus', () => {
        const project = tracksNamed(['Bass', 'Bass Drum', 'Drum Bus']);
        const listedIds = [trackIdNamed(project, 'Bass'), trackIdNamed(project, 'Drum Bus')];

        for (const assertedId of [...listedIds, trackIdNamed(project, 'Bass Drum')]) {
            expect(resolveTrack('mute Bass, Drum Bus', assertedId, project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: listedIds,
            });
        }
    });

    it.each([
        ['mute Hi–Hat', ['Hi-Hat', 'Hi Hat'], 'Hi-Hat'],
        ['mute Lead–Vox', ['Lead-Vox', 'Lead Vox'], 'Lead-Vox'],
        // The prompt types Café decomposed (NFD), the track name composed (NFC).
        ['mute Café', ['Café', 'Cafe'], 'Café'],
    ])(
        'resolves "%s" among %j to the name it types once dashes and composition are read alike',
        (prompt, names, typed) => {
            const project = tracksNamed(names);
            const typedId = trackIdNamed(project, typed);

            expect(resolveTrack(prompt, typedId, project)).toEqual(resolvedTo(typedId, typed, 'exact-name'));
        }
    );
});

describe('a name read by the words a user types for it (#5395, #5450)', () => {
    it.each([
        ['mute the kick', ['01 Kick', 'Vocals'], '01 Kick'],
        ['mute Guitar2', ['Guitar 2', 'Vocals'], 'Guitar 2'],
        ['mute Bobs Guitar', ["Bob's Guitar", 'Vocals'], "Bob's Guitar"],
        ['mute the kick', ['Kick', '01 Kick'], 'Kick'],
        ['mute 01 kick', ['Kick', '01 Kick'], '01 Kick'],
        ['mute 02 kick', ['01 Kick', '02 Kick'], '02 Kick'],
        ['mute Guitar2', ['Guitar', 'Guitar 2'], 'Guitar 2'],
        ['mute Bobs Guitar', ["Bob's Guitar", 'Guitar'], "Bob's Guitar"],
        ['mute Lead, Lead', ['Lead', 'Lead Lead'], 'Lead Lead'],
        ['mute kick/snare/room', ['Kick', 'Snare', 'Kick/Snare', 'Kick Snare Room'], 'Kick Snare Room'],
        ['mute kick', ['01 Kick', '02 Snare'], '01 Kick'],
        ['mute kick two', ['Kick', 'Snare'], 'Kick'],
        ['mute kick number 2', ['Kick', 'Snare'], 'Kick'],
        ['mute the kick, no more', ['01 Kick', '02 Snare'], '01 Kick'],
        ['mute 808Kick', ['808 Kick', 'Vocals'], '808 Kick'],
        ['mute kit/room/snare', ['Kit Room Snare', 'Room', 'Snare'], 'Kit Room Snare'],
        ['set the kick track volume to 75%', ['01 Kick', '02 Snare'], '01 Kick'],
        ['mute bobs guitar', ["01 Bob's Guitar", 'Vocals'], "01 Bob's Guitar"],
        ['set 50% kick', ['01 Kick', '02 Snare'], '01 Kick'],
        ['mute bass guitar/drums/keys', ['Bass Guitar Drums Keys', 'Bass', 'Drums', 'Keys'], 'Bass Guitar Drums Keys'],
    ])('resolves "%s" among %j to %s and no sibling', (prompt, names, picked) => {
        const project = tracksNamed(names);
        const pickedId = trackIdNamed(project, picked);

        expect(resolveTrack(prompt, pickedId, project)).toEqual(resolvedTo(pickedId, picked, 'exact-name'));
        for (const sibling of names.filter((name) => name !== picked)) {
            expect(resolveTrack(prompt, trackIdNamed(project, sibling), project)).toMatchObject({
                status: 'rejected',
                reason: 'asserted-target-mismatch',
            });
        }
    });

    it('keeps "mute the kick" ambiguous between 01 Kick and 02 Kick', () => {
        const project = tracksNamed(['01 Kick', '02 Kick']);
        const siblingIds = [trackIdNamed(project, '01 Kick'), trackIdNamed(project, '02 Kick')];

        for (const assertedId of siblingIds) {
            expect(resolveTrack('mute the kick', assertedId, project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: siblingIds,
            });
        }
    });

    it.each([
        ['mute Guitar2', ['Guitar', 'Vocals'], 'Guitar'],
        ['mute 02 kick', ['01 Kick', 'Vocals'], '01 Kick'],
        ['mute Bassguitar', ['Bass Guitar', 'Vocals'], 'Bass Guitar'],
        ['mute Bobs', ['Bob', 'Vocals'], 'Bob'],
    ])('never resolves "%s" among %j to %s, which it does not state', (prompt, names, refused) => {
        const project = tracksNamed(names);

        expect(resolveTrack(prompt, trackIdNamed(project, refused), project)).toMatchObject({ status: 'rejected' });
    });

    it('finds no candidate for "mute lead" among Synth2 Lead and Vocals, since "Synth2" holds a figure but is no index word', () => {
        const project = tracksNamed(['Synth2 Lead', 'Vocals']);

        expect(resolveTrack('mute lead', trackIdNamed(project, 'Synth2 Lead'), project)).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
    });

    it('finds no candidate for "mute kick" among 3rd Kick and Vocals, since "3rd" opens with a figure but is no index word', () => {
        const project = tracksNamed(['3rd Kick', 'Vocals']);

        expect(resolveTrack('mute kick', trackIdNamed(project, '3rd Kick'), project)).toMatchObject({
            status: 'rejected',
            reason: 'ungrounded-target',
        });
    });

    it.each([
        'mute the 2nd kick',
        'mute 02: kick',
        'mute the second kick',
        'mute track2 kick',
        'mute track 2 kick',
        'mute kick 2',
        'mute kick two',
        'mute kick number 2',
        'mute kick no. 2',
        'set kick two volume to 75%',
        'mute kick track 2',
        'mute kick track two',
        'set kick 200',
    ])('never resolves "%s" to 01 Kick, whose index another figure-led word replaces', (prompt) => {
        const project = tracksNamed(['01 Kick', '02 Snare']);

        expect(resolveTrack(prompt, trackIdNamed(project, '01 Kick'), project)).toMatchObject({
            status: 'rejected',
        });
    });

    it.each([
        'set kick volume to 50%',
        'turn kick down 2 dB',
        'set kick 50%',
        'turn kick down by 2 dB',
        'set kick 1.5 dB',
        'set kick 3db',
        'set kick -6db',
        'set kick number 50%',
        'set kick no 3 dB',
    ])('resolves "%s" to 01 Kick, whose figure carries a value unit', (prompt) => {
        const project = tracksNamed(['01 Kick', '02 Snare']);
        const kickId = trackIdNamed(project, '01 Kick');

        expect(resolveTrack(prompt, kickId, project)).toMatchObject({ status: 'resolved', id: kickId });
    });

    it.each([
        ['set kick 200 Hz', '01 Kick'],
        ['delay snare 10 ms', '03 Snare'],
        ['transpose bass 12 semitones', '02 Bass'],
    ])('resolves "%s" to %s, whose figure carries a unit', (prompt, picked) => {
        const project = tracksNamed(['01 Kick', '02 Bass', '03 Snare']);
        const pickedId = trackIdNamed(project, picked);

        expect(resolveTrack(prompt, pickedId, project)).toMatchObject({ status: 'resolved', id: pickedId });
    });

    it.each([
        'set kick 2 kHz',
        'set kick 2 kilohertz',
        'set kick 200 hz',
        'set kick 200 hertz',
        'set kick 120 bpm',
        'set kick 50 cents',
        'set kick 2 beats',
        'set kick 4 bars',
        'set kick 2 s',
        'set kick 2 secs',
        'set kick 10 ms',
        'set kick 10 milliseconds',
        'set kick 3 d b',
        'set kick 3db',
        'set kick 3 decibels',
    ])('resolves "%s" to 01 Kick, whose figure carries a unit the shared unit reader spells', (prompt) => {
        const project = tracksNamed(['01 Kick', '02 Snare']);
        const kickId = trackIdNamed(project, '01 Kick');

        expect(resolveTrack(prompt, kickId, project)).toMatchObject({ status: 'resolved', id: kickId });
    });

    it('never resolves "set kick 50%x" to 01 Kick, since a percent sign a letter follows states no percent', () => {
        const project = tracksNamed(['01 Kick', '02 Snare']);

        expect(resolveTrack('set kick 50%x', trackIdNamed(project, '01 Kick'), project)).toMatchObject({
            status: 'rejected',
        });
    });

    it('resolves "set kick up 2 clicks" to 01 Kick, since only a number sign announces the figure after the word beside the name', () => {
        const project = tracksNamed(['01 Kick', '02 Snare']);
        const kickId = trackIdNamed(project, '01 Kick');

        expect(resolveTrack('set kick up 2 clicks', kickId, project)).toMatchObject({ status: 'resolved', id: kickId });
    });

    it.each([
        'mute the kick, one bar at a time',
        'mute 02, kick',
        'mute track 2. kick',
        'mute track 2! kick',
        'mute track 2? kick',
        'mute track 2; kick',
    ])(
        'resolves "%s" to 01 Kick, since a sentence stop or a list comma parts the name from the figure or number word beyond it',
        (prompt) => {
            const project = tracksNamed(['01 Kick', '02 Snare']);
            const kickId = trackIdNamed(project, '01 Kick');

            expect(resolveTrack(prompt, kickId, project)).toMatchObject({ status: 'resolved', id: kickId });
        }
    );

    it.each([
        'First mute the kick. Second, solo the snare.',
        'First mute the kick? Second, solo the snare.',
        'First mute the kick! Second, solo the snare.',
        'First mute the kick; second, solo the snare.',
        'Mute track 2, kick and snare',
    ])(
        'reads both 01 Kick and 02 Snare in "%s", since a sentence stop or a list comma parts the kick from the position word',
        (prompt) => {
            const project = tracksNamed(['01 Kick', '02 Snare']);
            const kickId = trackIdNamed(project, '01 Kick');

            expect(resolveTrack(prompt, kickId, project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: [kickId, trackIdNamed(project, '02 Snare')],
            });
        }
    );

    it('resolves "bypass the Fix It EQ" to the device the user named Fix It EQ', () => {
        const project = namedTracksProject([
            { id: 'track-vocals', name: 'Vocals' },
            { id: 'track-keys', name: 'Keys' },
        ]);
        const [vocals, keys] = project.tracks;
        const context: ProjectContext = {
            ...project,
            tracks: [
                {
                    ...vocals!,
                    deviceCount: 1,
                    devices: [{ id: 'eq-fix-it', type: 'builtin-eq', name: 'Fix It EQ', bypassed: false }],
                },
                {
                    ...keys!,
                    deviceCount: 1,
                    devices: [{ id: 'eq-plain-keys', type: 'builtin-eq', name: 'EQ', bypassed: false }],
                },
            ],
            availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
        };
        const resolveDevice = (assertedId: string) =>
            resolveAgentReference({ prompt: 'bypass the Fix It EQ', assertedId, capability: 'device', context });

        expect(resolveDevice('eq-fix-it')).toEqual(resolvedTo('eq-fix-it', 'EQ', 'exact-name'));
        expect(resolveDevice('eq-plain-keys')).toMatchObject({
            status: 'rejected',
            reason: 'asserted-target-mismatch',
        });
    });

    describe('a device the user named after a track', () => {
        function deviceNamedVocalsProject(): ProjectContext {
            const project = namedTracksProject([
                { id: 'track-vocals', name: 'Vocals' },
                { id: 'track-keys', name: 'Keys' },
            ]);
            const [vocals, keys] = project.tracks;
            return {
                ...project,
                tracks: [
                    {
                        ...vocals!,
                        deviceCount: 1,
                        devices: [{ id: 'device-vocals-eq', type: 'builtin-eq', bypassed: false }],
                    },
                    {
                        ...keys!,
                        deviceCount: 1,
                        devices: [{ id: 'device-keys-vocals', type: 'builtin-eq', name: 'Vocals', bypassed: false }],
                    },
                ],
                availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
            };
        }

        function resolveDevice(prompt: string, assertedId: string) {
            return resolveAgentReference({
                prompt,
                assertedId,
                capability: 'device',
                context: deviceNamedVocalsProject(),
            });
        }

        it('keeps "mute Vocals" on the Vocals track', () => {
            expect(resolveTrack('mute Vocals', 'track-vocals', deviceNamedVocalsProject())).toEqual(
                resolvedTo('track-vocals', 'Vocals', 'exact-name')
            );
        });

        it('reads "bypass the EQ on Vocals" as the EQ the Vocals track owns', () => {
            expect(resolveDevice('bypass the EQ on Vocals', 'device-vocals-eq')).toMatchObject({
                status: 'resolved',
                id: 'device-vocals-eq',
            });
            expect(resolveDevice('bypass the EQ on Vocals', 'device-keys-vocals')).toMatchObject({
                status: 'rejected',
            });
        });
    });

    // The NFD prompt types "Cafe" and a combining acute accent; the literal id "cafe" is that word's plain fold.
    it.each([
        ['NFD', 'mute Cafe\u0301 Bus'],
        ['NFC', 'mute Caf\u00E9 Bus'],
    ])(
        'resolves the %s prompt "%s" to Café Bus beside Café and a literal id equal to its folded word',
        (_form, prompt) => {
            const project = namedTracksProject([
                { id: 'track-a', name: 'Café' },
                { id: 'cafe', name: 'Café Bus' },
            ]);

            expect(resolveTrack(prompt, 'cafe', project)).toEqual(resolvedTo('cafe', 'Café Bus', 'exact-name'));
            expect(resolveTrack(prompt, 'track-a', project)).toMatchObject({
                status: 'rejected',
                reason: 'asserted-target-mismatch',
            });
        }
    );

    function resolveTrackWithNumberForms(prompt: string, assertedId: string, project: ProjectContext) {
        return resolveAgentReference({
            prompt,
            assertedId,
            capability: 'track',
            context: project,
            naming: 'with-number-forms',
        });
    }

    it.each([
        ['mute the vocal', ['Vócal', 'Vocals'], 'Vócal'],
        ['mute the kick', ['01 Kick', 'Kicks'], 'Kicks'],
    ])('reads "%s" among %j as %s alone where the other name reads it less closely', (prompt, names, picked) => {
        const project = tracksNamed(names);
        const pickedId = trackIdNamed(project, picked);

        expect(resolveTrackWithNumberForms(prompt, pickedId, project)).toMatchObject({
            status: 'resolved',
            id: pickedId,
        });
        for (const sibling of names.filter((name) => name !== picked)) {
            expect(resolveTrackWithNumberForms(prompt, trackIdNamed(project, sibling), project)).toMatchObject({
                status: 'rejected',
            });
        }
    });

    it.each([
        ['mute kick/snare/room', ['Kick Snare Room', 'Kick', 'Snare', 'Room']],
        ['mute kick/snare top/room', ['Kick Snare Top Room', 'Kick', 'Snare', 'Snare Top', 'Room']],
    ])('never resolves "%s" to the first of %j, whose other names it lists', (prompt, names) => {
        const project = tracksNamed(names);

        expect(resolveTrack(prompt, trackIdNamed(project, names[0]!), project)).toMatchObject({
            status: 'rejected',
        });
    });

    it('never resolves "mute kick/snares/room" to Kick Snares Room when number forms count, since Snare reads "snares"', () => {
        const project = tracksNamed(['Kick Snares Room', 'Kick', 'Snare', 'Room']);

        expect(
            resolveTrackWithNumberForms('mute kick/snares/room', trackIdNamed(project, 'Kick Snares Room'), project)
        ).toMatchObject({ status: 'rejected' });
    });

    it('never resolves "mute kick/snare - top" to Kick Snare Top, whose slash lists Snare Top written with a wider joiner', () => {
        const project = tracksNamed(['Kick Snare Top', 'Kick', 'Snare Top']);

        expect(resolveTrack('mute kick/snare - top', trackIdNamed(project, 'Kick Snare Top'), project)).toMatchObject({
            status: 'rejected',
        });
    });

    it('refuses "mute kick/snare room" as ambiguous between Kick Snare and Room, since no sibling name opens the words after the slash', () => {
        const project = tracksNamed(['Kick Snare', 'Kick', 'Room']);

        expect(resolveTrack('mute kick/snare room', trackIdNamed(project, 'Kick Snare'), project)).toMatchObject({
            status: 'rejected',
            reason: 'ambiguous-target',
            candidateIds: [trackIdNamed(project, 'Kick Snare'), trackIdNamed(project, 'Room')],
        });
    });

    it('never reads the id x1 in "mute e\u0301x1", where a combining mark runs into it', () => {
        const project = namedTracksProject([{ id: 'x1', name: 'Bass' }]);

        expect(resolveTrack('mute e\u0301x1', 'x1', project)).toMatchObject({ status: 'rejected' });
    });

    describe('a literal id beside a device the user named', () => {
        function devicesOnVocals(devices: ProjectContext['tracks'][number]['devices']): ProjectContext {
            const project = namedTracksProject([{ id: 'track-vocals', name: 'Vocals' }]);
            return {
                ...project,
                tracks: [{ ...project.tracks[0]!, deviceCount: devices.length, devices }],
                availableDeviceTypes: [
                    { id: 'builtin-eq', name: 'EQ' },
                    { id: 'builtin-compressor', name: 'Compressor' },
                    { id: 'builtin-reverb', name: 'Reverb' },
                ],
            };
        }

        it('resolves "bypass fix-it" to the device whose id it is, never the EQ the user named Fix It', () => {
            const context = devicesOnVocals([
                { id: 'eq-fix', type: 'builtin-eq', name: 'Fix It', bypassed: false },
                { id: 'fix-it', type: 'builtin-compressor', name: 'Compressor', bypassed: false },
            ]);

            expect(
                resolveAgentReference({ prompt: 'bypass fix-it', assertedId: 'fix-it', capability: 'device', context })
            ).toMatchObject({ status: 'resolved', id: 'fix-it' });
        });

        it('refuses "bypass lead/vox" as ambiguous between the devices the user named Lead and Vox, never the one named Lead Vox', () => {
            const context = devicesOnVocals([
                { id: 'eq-lead', type: 'builtin-eq', name: 'Lead', bypassed: false },
                { id: 'comp-vox', type: 'builtin-compressor', name: 'Vox', bypassed: false },
                { id: 'verb-lead-vox', type: 'builtin-reverb', name: 'Lead Vox', bypassed: false },
            ]);

            expect(
                resolveAgentReference({
                    prompt: 'bypass lead/vox',
                    assertedId: 'verb-lead-vox',
                    capability: 'device',
                    context,
                })
            ).toMatchObject({ status: 'rejected', reason: 'ambiguous-target', candidateIds: ['eq-lead', 'comp-vox'] });
        });

        it('refuses "bypass lead/vox" as ambiguous between the EQ named Lead and the device whose id is vox, which the list names', () => {
            const context = devicesOnVocals([
                { id: 'eq-lead', type: 'builtin-eq', name: 'Lead', bypassed: false },
                { id: 'vox', type: 'builtin-compressor', name: 'Vox', bypassed: false },
                { id: 'verb-lead-vox', type: 'builtin-reverb', name: 'Lead Vox', bypassed: false },
            ]);

            expect(
                resolveAgentReference({
                    prompt: 'bypass lead/vox',
                    assertedId: 'verb-lead-vox',
                    capability: 'device',
                    context,
                })
            ).toMatchObject({ status: 'rejected', reason: 'ambiguous-target', candidateIds: ['eq-lead', 'vox'] });
        });

        it('never reads Lead Vox in "bypass lead-vox and lead/vox", whose one reading outside the id lead-vox the devices the user named Lead and Vox list', () => {
            const context = devicesOnVocals([
                { id: 'lead-vox', type: 'builtin-compressor', name: 'Compressor', bypassed: false },
                { id: 'eq-lead', type: 'builtin-eq', name: 'Lead', bypassed: false },
                { id: 'comp-vox', type: 'builtin-compressor', name: 'Vox', bypassed: false },
                { id: 'verb-lead-vox', type: 'builtin-reverb', name: 'Lead Vox', bypassed: false },
            ]);

            expect(
                resolveAgentReference({
                    prompt: 'bypass lead-vox and lead/vox',
                    assertedId: 'verb-lead-vox',
                    capability: 'device',
                    context,
                })
            ).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['lead-vox', 'eq-lead', 'comp-vox'],
            });
        });

        it('refuses "bypass lead vox and lead/vox" as ambiguous between Lead Vox and the device whose id is vox, whose second vox the devices the user named Lead and Vox list rather than Lead Vox', () => {
            const context = devicesOnVocals([
                { id: 'vox', type: 'builtin-compressor', name: 'Compressor', bypassed: false },
                { id: 'eq-lead', type: 'builtin-eq', name: 'Lead', bypassed: false },
                { id: 'comp-vox', type: 'builtin-compressor', name: 'Vox', bypassed: false },
                { id: 'verb-lead-vox', type: 'builtin-reverb', name: 'Lead Vox', bypassed: false },
            ]);

            expect(
                resolveAgentReference({
                    prompt: 'bypass lead vox and lead/vox',
                    assertedId: 'verb-lead-vox',
                    capability: 'device',
                    context,
                })
            ).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['vox', 'verb-lead-vox'],
            });
        });

        it('resolves "bypass the lead vox" to the EQ the user named Lead Vox, never the device whose id is lead', () => {
            const context = devicesOnVocals([
                { id: 'eq-lead', type: 'builtin-eq', name: 'Lead Vox', bypassed: false },
                { id: 'lead', type: 'builtin-compressor', name: 'Compressor', bypassed: false },
            ]);

            expect(
                resolveAgentReference({
                    prompt: 'bypass the lead vox',
                    assertedId: 'eq-lead',
                    capability: 'device',
                    context,
                })
            ).toMatchObject({ status: 'resolved', id: 'eq-lead' });
        });
    });

    describe('kind-noun disambiguation on colliding tracks', () => {
        function kindTracksProject(
            tracks: readonly { id: string; name: string; kind: ProjectContext['tracks'][number]['kind'] }[]
        ): ProjectContext {
            const project = createProjectState();
            const template = project.tracks[0]!;
            return {
                ...project,
                tracks: tracks.map(({ id, name, kind }) => ({ ...template, id, name, kind })),
                selectedTrackId: null,
            };
        }

        it('does not narrow "mute Strings and Strings Bus" using the outread "Strings" span inside "Strings Bus"', () => {
            const project = kindTracksProject([
                { id: 'strings-audio', name: 'Strings', kind: 'audio' },
                { id: 'strings-bus', name: 'Strings', kind: 'bus' },
                { id: 'strings-bus-named', name: 'Strings Bus', kind: 'bus' },
            ]);

            expect(resolveTrack('mute Strings and Strings Bus', 'strings-bus', project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['strings-audio', 'strings-bus', 'strings-bus-named'],
            });
        });

        it('does not narrow "mute Strings and Strings VCA" using the outread "Strings" span inside "Strings VCA"', () => {
            const project = kindTracksProject([
                { id: 'strings-audio', name: 'Strings', kind: 'audio' },
                { id: 'strings-vca', name: 'Strings', kind: 'vca' },
                { id: 'strings-vca-named', name: 'Strings VCA', kind: 'vca' },
            ]);

            expect(resolveTrack('mute Strings and Strings VCA', 'strings-vca', project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['strings-audio', 'strings-vca', 'strings-vca-named'],
            });
        });

        it('narrows only the colliding span in "mute Strings VCA and Strings Bus" without dropping Strings Bus', () => {
            const project = kindTracksProject([
                { id: 'strings-audio', name: 'Strings', kind: 'audio' },
                { id: 'strings-vca', name: 'Strings', kind: 'vca' },
                { id: 'strings-bus-named', name: 'Strings Bus', kind: 'bus' },
            ]);

            expect(resolveTrack('mute Strings VCA and Strings Bus', 'strings-vca', project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['strings-vca', 'strings-bus-named'],
            });
        });

        it('keeps both candidates ambiguous when a second unqualified occurrence is also stated', () => {
            const project = kindTracksProject([
                { id: 'strings-audio', name: 'Strings', kind: 'audio' },
                { id: 'strings-vca', name: 'Strings', kind: 'vca' },
            ]);

            expect(resolveTrack('mute Strings VCA and Strings', 'strings-vca', project)).toMatchObject({
                status: 'rejected',
                reason: 'ambiguous-target',
                candidateIds: ['strings-audio', 'strings-vca'],
            });
        });

        it('resolves "mute Strings VCA" to the VCA and "mute Strings track" to the non-VCA track', () => {
            const project = kindTracksProject([
                { id: 'strings-audio', name: 'Strings', kind: 'audio' },
                { id: 'strings-vca', name: 'Strings', kind: 'vca' },
            ]);

            expect(resolveTrack('mute Strings VCA', 'strings-vca', project)).toEqual(
                resolvedTo('strings-vca', 'Strings', 'exact-name')
            );
            expect(resolveTrack('mute Strings track', 'strings-audio', project)).toEqual(
                resolvedTo('strings-audio', 'Strings', 'exact-name')
            );
        });
    });
});
