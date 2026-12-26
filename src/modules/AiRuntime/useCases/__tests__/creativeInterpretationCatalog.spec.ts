import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../models/ProjectContext';
import { prepareCreativeInterpretationCatalog } from '../prepareCreativeInterpretationCatalog';

const clip = (id: string, name: string): ProjectContextClip => ({
    id,
    name,
    type: 'midi',
    startBeat: 0,
    endBeat: 4,
    noteCount: 0,
});

const track = (
    id: string,
    name: string,
    kind: ProjectContextTrack['kind'] = 'midi',
    clips: ProjectContextClip[] = []
): ProjectContextTrack => ({
    id,
    name,
    kind,
    muted: false,
    soloed: false,
    soloSafe: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    automationMode: 'read',
    clipCount: clips.length,
    deviceCount: 0,
    clips,
    devices: [],
});

function createContext(overrides: Partial<ProjectContext> = {}): ProjectContext {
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
        tracks: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'arrange',
        playheadPosition: 0,
        ...overrides,
    };
}

const REVISION = 'revision-creative-catalog';

describe('prepareCreativeInterpretationCatalog', () => {
    it('publishes create and read-only modes with track creation slots on an empty project', () => {
        const catalog = prepareCreativeInterpretationCatalog({
            prompt: 'create a jazz MIDI track',
            context: createContext(),
            projectRevision: REVISION,
        });

        expect(catalog.modes).toEqual(['create', 'read-only']);
        expect(catalog.targets).toEqual([]);
        expect(catalog.unresolvedExplicitReferences).toEqual([]);
        expect(catalog.creationSlots).toEqual([
            { candidateId: 'slot-1', objectType: 'track', parentCandidateId: null, budget: 4 },
            { candidateId: 'slot-2', objectType: 'device', parentCandidateId: 'slot-1', budget: 4 },
            { candidateId: 'slot-3', objectType: 'clip', parentCandidateId: 'slot-1', budget: 8 },
        ]);
    });

    it('publishes explicit track targets and midi creation slots when a midi track name appears in the prompt', () => {
        const context = createContext({
            tracks: [track('track-lead', 'Lead Synth', 'midi'), track('track-bass', 'Bass', 'audio')],
        });
        const catalog = prepareCreativeInterpretationCatalog({
            prompt: 'brighten Lead Synth',
            context,
            projectRevision: REVISION,
        });

        expect(catalog.modes).toEqual(['edit', 'create', 'read-only']);
        expect(catalog.targets).toEqual([
            {
                candidateId: 'target-1',
                provenance: 'explicit-reference',
                objectType: 'track',
                objectIds: ['track-lead'],
                parentTrackId: null,
                label: 'Lead Synth',
            },
        ]);
        expect(catalog.creationSlots).toEqual([
            { candidateId: 'slot-1', objectType: 'track', parentCandidateId: null, budget: 4 },
            { candidateId: 'slot-2', objectType: 'clip', parentCandidateId: 'target-1', budget: 8 },
            { candidateId: 'slot-3', objectType: 'notes', parentCandidateId: 'target-1', budget: 256 },
            { candidateId: 'slot-4', objectType: 'device', parentCandidateId: 'target-1', budget: 4 },
            { candidateId: 'slot-5', objectType: 'device', parentCandidateId: 'slot-1', budget: 4 },
            { candidateId: 'slot-6', objectType: 'clip', parentCandidateId: 'slot-1', budget: 8 },
        ]);
    });

    it('omits midi clip and notes creation slots for audio tracks', () => {
        const context = createContext({
            tracks: [track('track-vocal', 'Lead Vocal', 'audio')],
        });
        const catalog = prepareCreativeInterpretationCatalog({
            prompt: 'warm up Lead Vocal',
            context,
            projectRevision: REVISION,
        });

        expect(catalog.creationSlots).toEqual([
            { candidateId: 'slot-1', objectType: 'track', parentCandidateId: null, budget: 4 },
            { candidateId: 'slot-2', objectType: 'device', parentCandidateId: 'target-1', budget: 4 },
            { candidateId: 'slot-3', objectType: 'device', parentCandidateId: 'slot-1', budget: 4 },
            { candidateId: 'slot-4', objectType: 'clip', parentCandidateId: 'slot-1', budget: 8 },
        ]);
    });

    it('publishes contextual selection when no track or clip name is explicitly mentioned', () => {
        const context = createContext({
            tracks: [track('track-keys', 'Keys', 'midi', [clip('clip-intro', 'Intro Riff')])],
            selectedTrackId: 'track-keys',
            selectedClipId: 'clip-intro',
            selectedClipIds: ['clip-intro'],
        });
        const catalog = prepareCreativeInterpretationCatalog({
            prompt: 'make this warmer',
            context,
            projectRevision: REVISION,
        });

        expect(catalog.targets).toEqual([
            {
                candidateId: 'target-1',
                provenance: 'contextual-selection',
                objectType: 'track',
                objectIds: ['track-keys'],
                parentTrackId: null,
                label: 'Keys',
            },
            {
                candidateId: 'target-2',
                provenance: 'contextual-selection',
                objectType: 'clip',
                objectIds: ['clip-intro'],
                parentTrackId: 'track-keys',
                label: 'Intro Riff',
            },
        ]);
    });

    it('falls back to agent-decided plannable tracks excluding production-brief locks and frozen tracks', () => {
        const base = createContext({
            tracks: [
                {
                    ...track('track-drums', 'Drums', 'audio'),
                    canonicalRole: { role: 'drums', source: 'name-tags', evidence: 'name-tokens' },
                },
                {
                    ...track('track-vocal', 'Lead Vocal', 'audio'),
                    canonicalRole: { role: 'lead vocal', source: 'name-tags', evidence: 'name-tokens' },
                },
                {
                    ...track('track-frozen', 'Frozen Pad', 'audio'),
                    frozen: true,
                    canonicalRole: { role: 'pad', source: 'name-tags', evidence: 'name-tokens' },
                },
            ],
            productionBrief: {
                schemaVersion: 1,
                id: 'brief-1',
                revision: 1,
                vision: '',
                references: [],
                hardConstraints: [],
                preferences: [],
                sectionGoals: [],
                locks: [
                    {
                        id: 'lock-vocal',
                        scope: { kind: 'track', trackId: 'track-vocal' },
                        statement: 'Keep Lead Vocal locked',
                        createdAt: 1,
                    },
                ],
                trackRoles: [],
                decisions: [],
                unresolvedQuestions: [],
                sourceRunLinks: [],
                supersedesBriefId: null,
                supersededByBriefId: null,
                createdAt: 1,
                updatedAt: 1,
            },
        });
        const catalog = prepareCreativeInterpretationCatalog({
            prompt: 'make the mix warmer',
            context: base,
            projectRevision: REVISION,
            offersBrief: true,
        });

        expect(catalog.modes).toEqual(['edit', 'create', 'read-only', 'brief']);
        expect(catalog.targets).toEqual([
            {
                candidateId: 'target-1',
                provenance: 'agent-decided',
                objectType: 'track',
                objectIds: ['track-drums'],
                parentTrackId: null,
                label: 'Drums',
            },
        ]);
    });

    it('keeps an explicitly named target under a project-wide lock so admission can refuse it', () => {
        const projectWideLockContext = createContext({
            tracks: [
                {
                    ...track('track-keys', 'Keys', 'midi'),
                    canonicalRole: { role: 'keys', source: 'name-tags', evidence: 'name-tokens' },
                },
            ],
            productionBrief: {
                schemaVersion: 1,
                id: 'brief-1',
                revision: 1,
                vision: '',
                references: [],
                hardConstraints: [],
                preferences: [],
                sectionGoals: [],
                locks: [
                    {
                        id: 'lock-project',
                        scope: { kind: 'project' },
                        statement: 'Do not change the mix',
                        createdAt: 1,
                    },
                ],
                trackRoles: [],
                decisions: [],
                unresolvedQuestions: [],
                sourceRunLinks: [],
                supersedesBriefId: null,
                supersededByBriefId: null,
                createdAt: 1,
                updatedAt: 1,
            },
        });

        const explicit = prepareCreativeInterpretationCatalog({
            prompt: 'warm up Keys',
            context: projectWideLockContext,
            projectRevision: REVISION,
        });
        const agentDecided = prepareCreativeInterpretationCatalog({
            prompt: 'warm up the mix',
            context: projectWideLockContext,
            projectRevision: REVISION,
        });

        expect(explicit.targets).toEqual([
            {
                candidateId: 'target-1',
                provenance: 'explicit-reference',
                objectType: 'track',
                objectIds: ['track-keys'],
                parentTrackId: null,
                label: 'Keys',
            },
        ]);
        expect(agentDecided.targets).toEqual([]);
    });

    it('keeps object-scope locks and locked decisions protecting their track', () => {
        const tracks: ProjectContextTrack[] = [
            {
                ...track('track-keys', 'Keys', 'midi'),
                devices: [{ id: 'device-keys-eq', name: 'EQ', type: 'builtin-eq', bypassed: false }],
                deviceCount: 1,
            },
        ];
        const baseBrief: NonNullable<ProjectContext['productionBrief']> = {
            schemaVersion: 1,
            id: 'brief-1',
            revision: 1,
            vision: '',
            references: [],
            hardConstraints: [],
            preferences: [],
            sectionGoals: [],
            locks: [],
            trackRoles: [],
            decisions: [],
            unresolvedQuestions: [],
            sourceRunLinks: [],
            supersedesBriefId: null,
            supersededByBriefId: null,
            createdAt: 1,
            updatedAt: 1,
        };
        const objectLockedContext = createContext({
            tracks,
            productionBrief: {
                ...baseBrief,
                locks: [
                    {
                        id: 'lock-keys-eq',
                        scope: { kind: 'object', objectType: 'device', objectId: 'device-keys-eq' },
                        statement: 'Keep the Keys EQ locked',
                        createdAt: 1,
                    },
                ],
            },
        });
        const decisionLockedContext = createContext({
            tracks,
            productionBrief: {
                ...baseBrief,
                decisions: [
                    {
                        id: 'decision-keys',
                        scope: { kind: 'track', trackId: 'track-keys' },
                        statement: 'Keep Keys as recorded',
                        rationale: null,
                        status: 'locked',
                        sourceRunId: null,
                        relatedBatchId: null,
                        supersededByDecisionId: null,
                        createdAt: 1,
                    },
                ],
            },
        });

        for (const lockedContext of [objectLockedContext, decisionLockedContext]) {
            const catalog = prepareCreativeInterpretationCatalog({
                prompt: 'warm up Keys',
                context: lockedContext,
                projectRevision: REVISION,
            });
            expect(catalog.targets).toEqual([]);
        }
    });

    it('produces identical catalogs across active views and deterministic catalogId', () => {
        const base = createContext({ tracks: [track('track-keys', 'Keys', 'midi')] });
        const arrange = prepareCreativeInterpretationCatalog({
            prompt: 'warm up Keys',
            context: { ...base, activeView: 'arrange' },
            projectRevision: REVISION,
        });
        const clipView = prepareCreativeInterpretationCatalog({
            prompt: 'warm up Keys',
            context: { ...base, activeView: 'clip' },
            projectRevision: REVISION,
        });

        expect(clipView.targets).toEqual(arrange.targets);
        expect(clipView.creationSlots).toEqual(arrange.creationSlots);
        expect(clipView.modes).toEqual(arrange.modes);
    });
});
