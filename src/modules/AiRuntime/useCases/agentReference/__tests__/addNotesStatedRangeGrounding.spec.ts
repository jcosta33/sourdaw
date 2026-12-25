import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';

import { type CreativeRequestAuthority } from '../../../models/CreativeInterpretation';
import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { type ToolCallResult } from '../../../transformers/toolCallParser';
import { groundCompiledCommandBatch } from '../../groundCompiledCommandBatch';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { groundStatedNotesRange } from '../groundingStrategies/groundStatedNotesRange';

registerDeviceEnginePorts();

type MeterChange = { beat: number; numerator: number; denominator: number };

function makeClip(overrides: Partial<ProjectContextClip> = {}): ProjectContextClip {
    return {
        id: 'clip-verse',
        name: 'Verse',
        type: 'midi',
        startBeat: 0,
        endBeat: 16,
        gain: 1,
        locked: false,
        noteCount: 0,
        ...overrides,
    };
}

function makeTrack(
    id: string,
    name: string,
    kind: ProjectContextTrack['kind'],
    clips: ProjectContextClip[]
): ProjectContextTrack {
    return {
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
        outputId: 'master',
        clipCount: clips.length,
        deviceCount: 0,
        clips,
        devices: [],
        sends: [],
    };
}

function makeContext(overrides: Partial<ProjectContext> = {}): ProjectContext {
    return {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 16,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 16,
        metronomeEnabled: false,
        metronomeVolume: 0.5,
        masterGain: 1,
        tracks: [
            makeTrack('track-lead', 'Lead', 'midi', [makeClip()]),
            makeTrack('track-drums', 'Drums', 'midi', []),
            makeTrack('master', 'Master', 'master', []),
        ],
        sections: [],
        markers: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'arrange',
        playheadPosition: 0,
        ...overrides,
    };
}

function makeCreativeAuthority(context: ProjectContext): CreativeRequestAuthority {
    return {
        schemaVersion: 1,
        authorityId: 'auth-1',
        catalogId: 'cat-1',
        requestDigest: 'digest-1',
        revision: 'rev-1',
        selection: {
            trackId: context.selectedTrackId,
            clipId: context.selectedClipId,
            clipIds: [...context.selectedClipIds],
            activeView: context.activeView,
        },
        mode: 'edit',
        targets: [
            {
                provenance: 'explicit-reference',
                objectType: 'clip',
                objectIds: ['clip-verse'],
                parentTrackId: 'track-lead',
            },
        ],
        editDimensions: ['midi-content'],
        prohibitions: [],
        creationSlots: [{ objectType: 'notes', parentObjectId: 'clip-verse', budget: 8 }],
        uncertainty: 'none',
    };
}

function setMeter(timeSignature: [number, number], changes: readonly MeterChange[] = []) {
    transportStore.set({
        ...defaultTransportState,
        timeSignatureNumerator: timeSignature[0],
        timeSignatureDenominator: timeSignature[1],
    });
    timeSignatureMapStore.set({
        changes: changes.map((change, index) => ({ id: `change-${String(index)}`, ...change })),
    });
}

function note(startBeat: number, duration = 1, pitch = 60, velocity?: number) {
    return velocity === undefined ? { pitch, startBeat, duration } : { pitch, startBeat, duration, velocity };
}

function addNotesCall(clipId: string, notes: ReturnType<typeof note>[]): ToolCallResult {
    return { name: 'addNotes', arguments: { clipId, notes } };
}

function groundBridge(
    prompt: string,
    calls: readonly ToolCallResult[],
    context = makeContext(),
    extra: Partial<Parameters<typeof bridgeGroundedLlmToolCalls>[0]> = {}
) {
    return bridgeGroundedLlmToolCalls({ calls, context, prompt, ...extra });
}

function groundBatch(
    prompt: string,
    calls: readonly ToolCallResult[],
    context = makeContext(),
    targetRanges: Array<{ startBeat: number; endBeat: number }> = [],
    targetIds: string[] = ['clip-verse']
) {
    return groundCompiledCommandBatch({
        toolCalls: [...calls],
        context,
        prompt,
        projectRevision: 'rev-1',
        compilerEvidence: undefined,
        workflowCapabilityId: undefined,
        selectedCompilations: [],
        transformCommands: [],
        transformTargetIds: [],
        creativeAuthority: undefined,
        providerProposal: {
            semantic: { classification: 'simple', uncertainty: [] },
            objective: prompt,
            constraints: [],
            scope: {
                targetIds,
                targetRanges,
                protectedTargetIds: [],
                protectedRanges: [],
            },
            capabilityIds: [],
            assetIds: [],
            alternatives: [],
            validationStrategy: [],
            stoppingConditions: [],
        },
    });
}

beforeEach(() => {
    setMeter([4, 4]);
    grooveTemplateStore.set(defaultGrooveTemplateState);
});

afterEach(() => {
    transportStore.set(defaultTransportState);
    timeSignatureMapStore.set({ changes: [] });
    grooveTemplateStore.set(defaultGrooveTemplateState);
});

describe('addNotes stated range grounding (#9056)', () => {
    it('refuses a note at beat 12 when the request asks for only bars 1 to 2 even if plan.scope.targetRanges lies', () => {
        const result = groundBatch(
            'add notes to the Verse clip only in bars 1 to 2',
            [addNotesCall('clip-verse', [note(12, 1, 60, 100)])],
            makeContext(),
            [{ startBeat: 12, endBeat: 12 }],
            ['clip-verse']
        );

        expect(result).toMatchObject({
            status: 'rejected',
            rejectionReason: expect.stringMatching(
                /Note 0 sounds at project beats 12 to 13, outside the requested range of beats 0 to 8\./i
            ),
            rejectionEvidence: {
                kind: 'constraint',
                command: { index: 0, name: 'addNotes' },
                reason: expect.stringMatching(/beats?\s+12\b.*outside.*beats?\s+0\s+to\s+8\b/i),
            },
        });
    });

    it('still enforces stated ranges on an existing clip under an admitted creativeAuthority', () => {
        const context = makeContext();
        const creativeAuthority = makeCreativeAuthority(context);
        const prompt = 'add notes to the Verse clip only in bars 1 to 2';

        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(12, 1, 60, 100)])], context, {
            creativeAuthority,
        });
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toContainEqual(
            expect.objectContaining({
                name: 'addNotes',
                reason: expect.stringMatching(/outside the requested range of beats 0 to 8/i),
            })
        );

        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(0, 1, 60, 100)])], context, {
            creativeAuthority,
        });
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);
    });

    it.each([
        ['in bars 1 to 2', [note(0, 1, 60, 100), note(4, 4, 60, 100)], [note(8, 1, 60, 100)], 'beats 0 to 8'],
        [
            'at bar 2',
            [note(4, 1, 60, 100), note(6, 2, 60, 100)],
            [note(3, 1, 60, 100), note(7, 2, 60, 100), note(8, 1, 60, 100)],
            'beats 4 to 8',
        ],
        ['in bar 2', [note(4, 4, 60, 100)], [note(0, 1, 60, 100), note(8, 1, 60, 100)], 'beats 4 to 8'],
        [
            'from beat 0 to beat 8',
            [note(0, 4, 60, 100), note(4, 4, 60, 100)],
            [note(7, 2, 60, 100), note(8, 1, 60, 100)],
            'beats 0 to 8',
        ],
        [
            'from beat 0.5 to beat 4.5',
            [note(0.5, 4, 60, 100)],
            [note(0, 1, 60, 100), note(4, 1, 60, 100)],
            'beats 0.5 to 4.5',
        ],
    ])('honors "%s" for admitted and refused notes', (phrase, allowedNotes, rejectedNotes, expectedRange) => {
        const prompt = `add notes to the Verse clip ${phrase}`;

        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', allowedNotes)]);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        for (const badNote of rejectedNotes) {
            const refused = groundBridge(prompt, [addNotesCall('clip-verse', [badNote])]);
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
                    reason: expect.stringContaining(`outside the requested range of ${expectedRange}`),
                })
            );
        }
    });

    it('honors a named section range such as "in the Chorus"', () => {
        const context = makeContext({
            sections: [{ id: 'sec-chorus', name: 'Chorus', startBeat: 8, endBeat: 12 }],
        });
        const prompt = 'add notes to the Verse clip in the Chorus';

        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(8, 4, 60, 100)])], context);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const before = groundBridge(prompt, [addNotesCall('clip-verse', [note(7, 1, 60, 100)])], context);
        expect(before.actions).toEqual([]);
        expect(before.rejections[0]?.reason).toMatch(/outside the requested range of beats 8 to 12/i);

        const past = groundBridge(prompt, [addNotesCall('clip-verse', [note(11, 2, 60, 100)])], context);
        expect(past.actions).toEqual([]);
        expect(past.rejections[0]?.reason).toMatch(/outside the requested range of beats 8 to 12/i);
    });

    it.each([
        ['Intro and Verse', 'in the Intro and Verse'],
        ['Break, Pt 2', 'in the Break, Pt 2'],
    ])('honors section name "%s" containing a clause separator', (sectionName, phrase) => {
        const context = makeContext({
            sections: [{ id: 'sec-special', name: sectionName, startBeat: 0, endBeat: 4 }],
        });
        const prompt = `add notes to the Verse clip ${phrase}`;

        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(0, 1, 60, 100)])], context);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(12, 1, 60, 100)])], context);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/outside the requested range of beats 0 to 4/i);
    });

    it.each([
        'add notes to the Verse clip, only in bars 1 to 2',
        'add notes to the Verse clip, but only in bars 1 to 2',
        'In bars 1 to 2, add notes to the Verse clip',
        'Set Drums to -3 dB and in bars 1 to 2, add notes to the Verse clip',
        'Set Drums to -3 dB, in bars 1 to 2, add notes to the Verse clip',
    ])('honors positive phrasing "%s"', (prompt) => {
        const calls: ToolCallResult[] = prompt.startsWith('Set Drums')
            ? [
                  { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                  addNotesCall('clip-verse', [note(0, 1, 60, 100)]),
              ]
            : [addNotesCall('clip-verse', [note(4, 4, 60, 100)])];
        const admitted = groundBridge(prompt, calls);
        expect(admitted.rejections.filter((rejection) => rejection.name === 'addNotes')).toEqual([]);
        expect(admitted.actions.some((action) => action.type === 'addNotes')).toBe(true);

        const refusedCalls: ToolCallResult[] = prompt.startsWith('Set Drums')
            ? [
                  { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                  addNotesCall('clip-verse', [note(12, 1, 60, 100)]),
              ]
            : [addNotesCall('clip-verse', [note(8, 1, 60, 100)])];
        const refused = groundBridge(prompt, refusedCalls);
        expect(refused.actions.some((action) => action.type === 'addNotes')).toBe(false);
        expect(refused.rejections).toContainEqual(
            expect.objectContaining({
                name: 'addNotes',
                reason: expect.stringMatching(/outside the requested range of beats 0 to 8/i),
            })
        );
    });

    it.each([
        'no problem, add notes to the Verse clip in bar 2',
        "don't worry, add notes to the Verse clip in bar 2",
        'add notes without rushing to the Verse clip in bar 2',
        'add notes with no swing to the Verse clip in bar 2',
    ])('does not treat unrelated negation as an excluded range in "%s"', (prompt) => {
        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(4, 1, 60, 100)])]);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(8, 1, 60, 100)])]);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/outside the requested range of beats 4 to 8/i);
    });

    it('resolves non-zero clip startBeat in project beats', () => {
        const context = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [makeClip({ startBeat: 8, endBeat: 24 })]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });

        const admitted = groundBridge(
            'add notes to the Verse clip in bars 3 to 4',
            [addNotesCall('clip-verse', [note(0, 4, 60, 100), note(4, 4, 60, 100)])],
            context
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const spanning = groundBridge(
            'add notes to the Verse clip in bars 3 to 4',
            [addNotesCall('clip-verse', [note(7, 2, 60, 100)])],
            context
        );
        expect(spanning.actions).toEqual([]);
        expect(spanning.rejections[0]?.reason).toMatch(/outside the requested range of beats 8 to 16/i);

        const past = groundBridge(
            'add notes to the Verse clip in bars 3 to 4',
            [addNotesCall('clip-verse', [note(8, 1, 60, 100)])],
            context
        );
        expect(past.actions).toEqual([]);
        expect(past.rejections[0]?.reason).toMatch(/outside the requested range of beats 8 to 16/i);

        const wrongBars = groundBridge(
            'add notes to the Verse clip only in bars 1 to 2',
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
            context
        );
        expect(wrongBars.actions).toEqual([]);
        expect(wrongBars.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);
    });

    it('accounts for positive, negative, and fractional midiOffsetBeats on slipped clips', () => {
        const slippedPositive = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [makeClip({ startBeat: 8, endBeat: 24, midiOffsetBeats: 4 })]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const admitted = groundBridge(
            'add notes to the Verse clip in bars 3 to 4',
            [addNotesCall('clip-verse', [note(4, 1, 60, 100)])],
            slippedPositive
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(
            'add notes to the Verse clip in bars 3 to 4',
            [addNotesCall('clip-verse', [note(12, 1, 60, 100)])],
            slippedPositive
        );
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+16\b.*outside.*beats?\s+8\s+to\s+16\b/i);

        // startBeat 4, midiOffsetBeats -2.5 => media 0 sounds at project 6.5..7.5
        const slippedNegative = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({ startBeat: 4, endBeat: 16, midiOffsetBeats: -2.5 }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const negAdmitted = groundBridge(
            'add notes to the Verse clip from beat 6 to beat 8',
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
            slippedNegative
        );
        expect(negAdmitted.rejections).toEqual([]);
        expect(negAdmitted.actions).toHaveLength(1);

        const negRefused = groundBridge(
            'add notes to the Verse clip from beat 4 to beat 6',
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
            slippedNegative
        );
        expect(negRefused.actions).toEqual([]);
        expect(negRefused.rejections[0]?.reason).toMatch(
            /beats?\s+6\.5\b.*to\s+7\.5\b.*outside.*beats?\s+4\s+to\s+6\b/i
        );
    });

    it('checks every sounding pass of looped clips including partial last pass and loop-seam wrap', () => {
        const looped = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({ startBeat: 0, endBeat: 16, loopEnabled: true, loopLength: 4 }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const refused = groundBridge(
            'add notes to the Verse clip only in bars 1 to 2',
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
            looped
        );
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);

        const admitted = groundBridge(
            'add notes to the Verse clip in bars 1 to 4',
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
            looped
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        // Partial last pass: clip [0, 10), loopLength 4 => passes [0, 4), [4, 8), [8, 10)
        // Note at 1, duration 2 repeats at 9..10 on the partial last pass.
        const partial = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({ startBeat: 0, endBeat: 10, loopEnabled: true, loopLength: 4 }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const partialRefused = groundBridge(
            'add notes to the Verse clip from beat 0 to beat 9',
            [addNotesCall('clip-verse', [note(1, 2, 60, 100)])],
            partial
        );
        expect(partialRefused.actions).toEqual([]);
        expect(partialRefused.rejections[0]?.reason).toMatch(/beats?\s+9\b.*outside.*beats?\s+0\s+to\s+9\b/i);

        // Note wrapping across a loop seam: note at 3 duration 2 in loopLength 4 wraps tail to pass head 0..1.
        // In clip [0, 4), asking for beats 2 to 4 must refuse the wrapped pass-head tail at 0..1!
        const wrapped = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({ startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const wrappedRefused = groundBridge(
            'add notes to the Verse clip from beat 2 to beat 4',
            [addNotesCall('clip-verse', [note(3, 2, 60, 100)])],
            wrapped
        );
        expect(wrappedRefused.actions).toEqual([]);
        expect(wrappedRefused.rejections[0]?.reason).toMatch(/beats?\s+0\b.*to\s+1\b.*outside.*beats?\s+2\s+to\s+4\b/i);
    });

    it('projects trimmed-phase passes for anchored looped clips (positive and negative advance) and stale fields', () => {
        const positiveAdvance = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({
                        startBeat: 2,
                        endBeat: 10,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 0,
                        midiOffsetBeats: 2,
                    }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const admitted = groundBridge(
            'add notes to the Verse clip in bars 1 to 2',
            [addNotesCall('clip-verse', [note(2, 1, 60, 100)])],
            positiveAdvance
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(
            'add notes to the Verse clip in bars 1 to 2',
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
            positiveAdvance
        );
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);

        // Negative advance: startBeat 2, endBeat 10, loopOriginBeat 4, loopLength 4 => valid content window [2, 6).
        // With advance = -2, entryOffsetBeat = 4 and regionStartBeat = 2:
        // - media 4 sounds at [2, 3) and [6, 7) (fits bars 1 to 2 = [0, 8))
        // - media 2 sounds at [4, 5) and [8, 9) (leaves bars 1 to 2 at beats 8 to 9)
        const negativeAdvance = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({
                        startBeat: 2,
                        endBeat: 10,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 4,
                        midiOffsetBeats: 0,
                    }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const negAdvAdmitted = groundBridge(
            'add notes to the Verse clip in bars 1 to 2',
            [addNotesCall('clip-verse', [note(4, 1, 60, 100)])],
            negativeAdvance
        );
        expect(negAdvAdmitted.rejections).toEqual([]);
        expect(negAdvAdmitted.actions).toHaveLength(1);

        const negAdvRefused = groundBridge(
            'add notes to the Verse clip in bars 1 to 2',
            [addNotesCall('clip-verse', [note(2, 1, 60, 100)])],
            negativeAdvance
        );
        expect(negAdvRefused.actions).toEqual([]);
        expect(negAdvRefused.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);

        // Stale loopOriginBeat ignored when loopEnabled is false (no loopLength)
        const unloopedStale = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({
                        startBeat: 0,
                        endBeat: 16,
                        loopEnabled: false,
                        loopOriginBeat: 2,
                    }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const staleAdmitted = groundBridge(
            'add notes to the Verse clip from beat 2 to beat 3',
            [addNotesCall('clip-verse', [note(2, 1, 60, 100)])],
            unloopedStale
        );
        expect(staleAdmitted.rejections).toEqual([]);
        expect(staleAdmitted.actions).toHaveLength(1);

        // loopEnabled: true with loopLength undefined loops the clip's own duration (single pass here)
        const loopNoLength = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [makeClip({ startBeat: 0, endBeat: 16, loopEnabled: true })]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        expect(
            groundBridge(
                'add notes to the Verse clip in bars 1 to 2',
                [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
                loopNoLength
            ).rejections
        ).toEqual([]);

        // loopLength larger than clip duration (32 on a 16-beat clip) keeps a single pass
        const loopOversized = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({ startBeat: 0, endBeat: 16, loopEnabled: true, loopLength: 32 }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        expect(
            groundBridge(
                'add notes to the Verse clip in bars 1 to 2',
                [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
                loopOversized
            ).rejections
        ).toEqual([]);

        // Non-finite loopOriginBeat degrades cleanly (no NaN)
        const nonFiniteOrigin = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({
                        startBeat: 0,
                        endBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: Number.NaN,
                    }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const nanRefused = groundBridge(
            'add notes to the Verse clip in bars 1 to 2',
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
            nonFiniteOrigin
        );
        expect(nanRefused.actions).toEqual([]);
        expect(nanRefused.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);

        // Non-finite velocity is sanitized to default 100 and range-checked cleanly
        const nanVelocity = groundStatedNotesRange({
            catalog: getExecutableAppActionGroundingCatalog(),
            clipId: 'clip-verse',
            context: makeContext(),
            notes: [{ pitch: 60, startBeat: 12, duration: 1, velocity: Number.NaN }],
            plannedActionNames: ['addNotes'],
            prompt: 'add notes to the Verse clip in bars 1 to 2',
            scopeStart: 0,
        });
        expect(nanVelocity).toMatch(
            /Note 0 sounds at project beats 12 to 13, outside the requested range of beats 0 to 8/i
        );
    });

    it('uses the tempo/meter map via getBarStartBeat for meter changes including mid-bar changes', () => {
        // Bar 1 in 3/4 = [0, 3), Bar 2 in 4/4 = [3, 7)
        setMeter([3, 4], [{ beat: 3, numerator: 4, denominator: 4 }]);
        const meterContext = makeContext({ timeSignature: [3, 4] });
        const admitted = groundBridge(
            'add notes to the Verse clip in bar 2',
            [addNotesCall('clip-verse', [note(3, 4, 60, 100)])],
            meterContext
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(
            'add notes to the Verse clip in bar 2',
            [addNotesCall('clip-verse', [note(7, 1, 60, 100)])],
            meterContext
        );
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+7\b.*outside.*beats?\s+3\s+to\s+7\b/i);

        // Mid-bar meter change: 4/4 -> 3/4 at beat 6 => bar 1 = [0, 4), bar 2 = [4, 6) + 3/4 bar 2 = [6, 9) -> ends at 9
        setMeter([4, 4], [{ beat: 6, numerator: 3, denominator: 4 }]);
        const midBarContext = makeContext({ timeSignature: [4, 4] });
        const midBarAdmitted = groundBridge(
            'add notes to the Verse clip in bar 2',
            [addNotesCall('clip-verse', [note(8, 1, 60, 100)])],
            midBarContext
        );
        expect(midBarAdmitted.rejections).toEqual([]);
        expect(midBarAdmitted.actions).toHaveLength(1);

        const midBarRefused = groundBridge(
            'add notes to the Verse clip in bar 2',
            [addNotesCall('clip-verse', [note(9, 1, 60, 100)])],
            midBarContext
        );
        expect(midBarRefused.actions).toEqual([]);
        expect(midBarRefused.rejections[0]?.reason).toMatch(/beats?\s+9\b.*outside.*beats?\s+4\s+to\s+9\b/i);
    });

    it('honors CLIP_LOOP_WINDOW_BEAT_TOLERANCE at range start and end boundaries', () => {
        const prompt = 'add notes to the Verse clip from beat 4 to beat 8';

        expect(groundBridge(prompt, [addNotesCall('clip-verse', [note(4 - 2e-9, 1, 60, 100)])]).actions).toEqual([]);
        expect(groundBridge(prompt, [addNotesCall('clip-verse', [note(4 - 0.5e-9, 1, 60, 100)])]).rejections).toEqual(
            []
        );
        expect(groundBridge(prompt, [addNotesCall('clip-verse', [note(7, 1 + 0.5e-9, 60, 100)])]).rejections).toEqual(
            []
        );
        expect(groundBridge(prompt, [addNotesCall('clip-verse', [note(7, 1 + 2e-9, 60, 100)])]).actions).toEqual([]);

        // Upper half-open start bound: rangeEnd - 0.5e-9 refused, rangeEnd - 2e-9 admitted
        const catalog = getExecutableAppActionGroundingCatalog();
        const context = makeContext();
        expect(
            groundStatedNotesRange({
                catalog,
                clipId: 'clip-verse',
                context,
                notes: [note(8 - 0.5e-9, 0.5e-9, 60, 100)],
                plannedActionNames: ['addNotes'],
                prompt,
                scopeStart: 0,
            })
        ).toMatch(/outside the requested range of beats 4 to 8/i);
        expect(
            groundStatedNotesRange({
                catalog,
                clipId: 'clip-verse',
                context,
                notes: [note(8 - 2e-9, 1e-9, 60, 100)],
                plannedActionNames: ['addNotes'],
                prompt,
                scopeStart: 0,
            })
        ).toBeNull();
    });

    it('checks sounding positions shifted by an active grooveTemplateStore assignment and handles omitted velocity', () => {
        grooveTemplateStore.set({
            templates: [
                ...defaultGrooveTemplateState.templates,
                {
                    id: 'groove-late',
                    name: 'Late Push',
                    schemaVersion: 1,
                    subdivision: '1/16',
                    provenance: { type: 'user', sourceId: 'clip-src' },
                    slots: Array.from({ length: 16 }, (_, index) => ({
                        index,
                        timingOffset: index === 0 ? 0.25 : 0,
                        dynamicsOffset: 0,
                    })),
                },
            ],
            assignments: [
                {
                    consumerType: 'clip',
                    consumerId: 'clip-verse',
                    templateId: 'groove-late',
                    amount: 1,
                },
            ],
        });

        // A '1/16' slot is 0.25 beats wide, so timingOffset 0.25 shifts slot 0 by 0.0625 beats:
        // raw note 4..8 sounds at project beats 4.0625..8.0625 (outside [0, 8)).
        const groovedRefused = groundBridge('add notes to the Verse clip in bars 1 to 2', [
            addNotesCall('clip-verse', [note(4, 4)]),
        ]);
        expect(groovedRefused.actions).toEqual([]);
        expect(groovedRefused.rejections[0]?.reason).toMatch(
            /beats?\s+4\.0625\b.*to\s+8\.0625\b.*outside.*beats?\s+0\s+to\s+8\b/i
        );
    });

    it('admits fullwidth digits via NFKC normalization', () => {
        const prompt = 'add notes to the Verse clip in bars \uFF11 to \uFF12';
        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(4, 1, 60, 100)])]);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(8, 1, 60, 100)])]);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/outside the requested range of beats 0 to 8/i);
    });

    describe('requests naming no place behave as before', () => {
        it.each([
            ['plain request', 'add notes to the Verse clip', makeContext()],
            [
                'clip whose name contains a bar phrase',
                'add notes to the Break at bar 9 clip',
                makeContext({
                    tracks: [
                        makeTrack('track-lead', 'Lead', 'midi', [
                            makeClip({ id: 'clip-verse', name: 'Break at bar 9' }),
                        ]),
                        makeTrack('master', 'Master', 'master', []),
                    ],
                }),
            ],
            [
                'clip whose name contains a number',
                'add notes to the Take 2 clip',
                makeContext({
                    tracks: [
                        makeTrack('track-lead', 'Lead', 'midi', [makeClip({ id: 'clip-verse', name: 'Take 2' })]),
                        makeTrack('master', 'Master', 'master', []),
                    ],
                }),
            ],
            ['rhythmic note value', 'add notes as quarter notes to the Verse clip', makeContext()],
            ['64th note value', 'add notes as 64th notes to the Verse clip', makeContext()],
            ['1/4 note value', 'add notes as 1/4 notes to the Verse clip', makeContext()],
            ['duration without place opener', 'add notes to the Verse clip for 2 beats', makeContext()],
            ['spelled duration without place opener', 'add notes to the Verse clip for two beats', makeContext()],
            [
                'spelled bar-count modifier without place opener',
                'add notes for a two-bar riff to the Verse clip',
                makeContext(),
            ],
            ['fractional beat duration', 'add notes lasting half a beat to the Verse clip', makeContext()],
            ['fractional bar duration', 'add notes to the Verse clip for half a bar', makeContext()],
            ['repetition count', 'add notes repeating twice to the Verse clip', makeContext()],
            ['every beat feel phrase', 'add notes on every beat to the Verse clip', makeContext()],
            ['velocity preposition', 'add notes to the Verse clip at velocity 100', makeContext()],
            ['bar-count modifier without place opener', 'add notes for a 2-bar riff to the Verse clip', makeContext()],
            [
                'section sharing the clip name',
                'add notes to the Verse clip',
                makeContext({
                    sections: [{ id: 'sec-verse', name: 'Verse', startBeat: 0, endBeat: 4 }],
                }),
            ],
        ])('admits %s without enforcing a stated bar range', (_label, prompt, context) => {
            const result = groundBridge(prompt, [addNotesCall('clip-verse', [note(12, 1, 60, 100)])], context);
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });

        it('ignores a range belonging to another command clause in a compound request', () => {
            const result = groundBridge(
                'Set Drums to -3 dB in Chorus and add notes to the Verse clip',
                [
                    { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                    addNotesCall('clip-verse', [note(12, 1, 60, 100)]),
                ],
                makeContext({
                    sections: [{ id: 'sec-chorus', name: 'Chorus', startBeat: 0, endBeat: 4 }],
                })
            );

            expect(result.actions.some((action) => action.type === 'addNotes')).toBe(true);
            expect(result.rejections.filter((rejection) => rejection.name === 'addNotes')).toEqual([]);
        });

        it('ignores a beat range belonging to addClip in a compound request', () => {
            const result = groundBridge(
                'add a clip named Intro on Lead from beat 0 to beat 4 and add notes to the Verse clip',
                [
                    { name: 'addClip', arguments: { trackId: 'track-lead', name: 'Intro', startBeat: 0, endBeat: 4 } },
                    addNotesCall('clip-verse', [note(12, 1, 60, 100)]),
                ]
            );

            expect(result.actions.some((action) => action.type === 'addNotes')).toBe(true);
            expect(result.rejections.filter((rejection) => rejection.name === 'addNotes')).toEqual([]);
        });

        it('does not treat "in a 2-bar loop" as a timeline range', () => {
            const result = groundBridge('add notes to the Verse clip in a 2-bar loop', [
                addNotesCall('clip-verse', [note(12, 1, 60, 100)]),
            ]);
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });

        it('does not treat a device named "Chorus 2" in quotes as a section place', () => {
            const context = makeContext({
                sections: [{ id: 'sec-chorus', name: 'Chorus', startBeat: 0, endBeat: 4 }],
                tracks: [
                    makeTrack('track-lead', 'Lead', 'midi', [makeClip()]),
                    {
                        ...makeTrack('track-drums', 'Drums', 'midi', []),
                        devices: [{ id: 'dev-1', name: 'Chorus 2', type: 'chorus', bypassed: false }],
                    },
                    makeTrack('master', 'Master', 'master', []),
                ],
            });
            const result = groundBridge(
                'add notes to the Verse clip in "Chorus 2"',
                [addNotesCall('clip-verse', [note(12, 1, 60, 100)])],
                context
            );
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });

        it.each([
            ['bar 2', 'add notes to the Verse clip in "bar 2"'],
            ['bar 2 ', 'add notes to the Verse clip in "bar 2"'],
            ['the end', 'add notes to the Verse clip in "the end"'],
        ])('does not treat a device named "%s" in quotes as a time phrase even after merging', (deviceName, prompt) => {
            const context = makeContext({
                tracks: [
                    makeTrack('track-lead', 'Lead', 'midi', [makeClip()]),
                    {
                        ...makeTrack('track-drums', 'Drums', 'midi', []),
                        devices: [{ id: 'dev-1', name: deviceName, type: 'eq', bypassed: false }],
                    },
                    makeTrack('master', 'Master', 'master', []),
                ],
            });
            const result = groundBridge(prompt, [addNotesCall('clip-verse', [note(12, 1, 60, 100)])], context);
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });

        it('still refuses quoted "bar 2" when two separate devices are named "bar" and "2"', () => {
            const context = makeContext({
                tracks: [
                    makeTrack('track-lead', 'Lead', 'midi', [makeClip()]),
                    {
                        ...makeTrack('track-drums', 'Drums', 'midi', []),
                        devices: [
                            { id: 'dev-1', name: 'bar', type: 'eq', bypassed: false },
                            { id: 'dev-2', name: '2', type: 'eq', bypassed: false },
                        ],
                    },
                    makeTrack('master', 'Master', 'master', []),
                ],
            });
            const result = groundBridge(
                'add notes to the Verse clip in "bar 2"',
                [addNotesCall('clip-verse', [note(12, 1, 60, 100)])],
                context
            );
            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
                    reason: expect.stringMatching(/cannot enforce/i),
                })
            );
        });

        it('scopes clause-leading action negation to the clause containing the range', () => {
            const prompt = "don't add anything else, add notes to the Verse clip in bar 2";
            const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(4, 1, 60, 100)])]);
            expect(admitted.rejections).toEqual([]);
            expect(admitted.actions).toHaveLength(1);

            const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(8, 1, 60, 100)])]);
            expect(refused.actions).toEqual([]);
            expect(refused.rejections[0]?.reason).toMatch(/outside the requested range of beats 4 to 8/i);
        });
    });

    describe('fail-closed cases', () => {
        it('directly refuses en-dash action negation inside groundStatedNotesRange', () => {
            expect(
                groundStatedNotesRange({
                    catalog: getExecutableAppActionGroundingCatalog(),
                    clipId: 'clip-verse',
                    context: makeContext(),
                    notes: [note(4, 1, 60, 100)],
                    plannedActionNames: ['addNotes'],
                    prompt: "add notes to the Verse clip – don't put them in bar 2",
                    scopeStart: 0,
                })
            ).toMatch(/negated or excluded/i);
        });

        it.each([
            ['multiple bar places', 'add notes to the Verse clip in bars 1 to 2 and bar 4', /multiple/i],
            ['range with negated second bar', 'add notes to the Verse clip in bars 1 to 2, not bar 2', /multiple/i],
            ['outside range', 'add notes to the Verse clip outside bars 1 to 2', /cannot enforce/i],
            ['except range', 'add notes to the Verse clip except in bar 2', /negated or excluded/i],
            ['not in bar', 'add notes to the Verse clip not in bar 2', /negated or excluded|not grounded/i],
            ['everywhere, but in bar', 'add notes to the Verse clip everywhere, but in bar 2', /negated or excluded/i],
            ['everywhere but in bar', 'add notes to the Verse clip everywhere but in bar 2', /negated or excluded/i],
            ['anywhere but in bar', 'add notes to the Verse clip, anywhere but in bar 2', /negated or excluded/i],
            ['rather than in bar', 'add notes to the Verse clip rather than in bar 2', /negated or excluded/i],
            ['instead of in bar', 'add notes to the Verse clip instead of in bar 2', /negated or excluded/i],
            ['nowhere in bar', 'add notes to the Verse clip nowhere in bar 2', /negated or excluded/i],
            ['nothing in bar', 'add notes to the Verse clip nothing in bar 2', /negated or excluded/i],
            ['neither in bar', 'add notes to the Verse clip neither in bar 2', /negated or excluded/i],
            ['skip in bar', 'add notes to the Verse clip, skip in bar 2', /negated or excluded/i],
            ['avoid in bar', 'add notes to the Verse clip, avoid in bar 2', /negated or excluded/i],
            ['omit in bar', 'add notes to the Verse clip, omit in bar 2', /negated or excluded/i],
            ['exclude in bar', 'add notes to the Verse clip, exclude in bar 2', /negated or excluded/i],
            ['leave out in bar', 'add notes to the Verse clip, leave out in bar 2', /negated or excluded/i],
            ['skip chords in bar', 'add notes to the Verse clip, skip chords in bar 2', /negated or excluded/i],
            ['avoid chords in bar', 'add notes to the Verse clip, avoid chords in bar 2', /negated or excluded/i],
            ['no chords in bar', 'add notes to the Verse clip, no chords in bar 2', /negated or excluded/i],
            [
                'not a single note in bar',
                'add notes to the Verse clip, not a single note in bar 2',
                /negated or excluded/i,
            ],
            ['not the notes in bar', 'add notes to the Verse clip, not the notes in bar 2', /negated or excluded/i],
            ['omit the notes in bar', 'add notes to the Verse clip, omit the notes in bar 2', /negated or excluded/i],
            [
                'exclude the notes in bar',
                'add notes to the Verse clip, exclude the notes in bar 2',
                /negated or excluded/i,
            ],
            [
                'leave out the notes in bar',
                'add notes to the Verse clip, leave out the notes in bar 2',
                /negated or excluded/i,
            ],
            ['skip the chords in bar', 'add notes to the Verse clip, skip the chords in bar 2', /negated or excluded/i],
            ['avoid the notes in bar', 'add notes to the Verse clip, avoid the notes in bar 2', /negated or excluded/i],
            [
                "please just don't add notes",
                "add notes to the Verse clip, please just don't add notes in bar 2",
                /negated or excluded/i,
            ],
            [
                "en-dash don't put them in bar",
                "add notes to the Verse clip – don't put them in bar 2",
                /negated or excluded|not grounded/i,
            ],
            ['after a 2-bar intro', 'add notes to the Verse clip after a 2-bar intro', /cannot enforce/i],
            ['within a 2-bar window', 'add notes to the Verse clip within a 2-bar window', /cannot enforce/i],
            [
                'everywhere except in bar',
                'add notes to the Verse clip everywhere except in bar 2',
                /negated or excluded/i,
            ],
            ['zero notes in bar', 'add notes to the Verse clip, zero notes in bar 2', /negated or excluded/i],
            ["don't put any in bar", "add notes to the Verse clip, don't put any in bar 2", /negated or excluded/i],
            [
                "and don't put them in bar",
                "add notes to the Verse clip and don't put them in bar 2",
                /negated or excluded/i,
            ],
            [
                ", just don't add them in bar",
                "add notes to the Verse clip, just don't add them in bar 2",
                /negated or excluded/i,
            ],
            [
                ', but never put them in bar',
                'add notes to the Verse clip, but never put them in bar 2',
                /negated or excluded/i,
            ],
            ['contraction negation', "don't add notes to the Verse clip in bar 2", /negated or excluded|not grounded/i],
            ['out-of-range bar', 'add notes to the Verse clip in bar 99', /cannot enforce|bar/i],
            ['spelled bar number', 'add notes to the Verse clip in bar two', /cannot enforce/i],
            ['relative bar count (in)', 'add notes to the Verse clip in the first 2 bars', /cannot enforce/i],
            [
                'relative bar count (for the first)',
                'add notes to the Verse clip for the first 2 bars',
                /cannot enforce/i,
            ],
            ['relative bar count (for the last)', 'add notes to the Verse clip for the last 2 bars', /cannot enforce/i],
            [
                'relative bar count (for the whole)',
                'add notes to the Verse clip for the whole 2 bars',
                /cannot enforce/i,
            ],
            [
                'relative bar count (for the remaining)',
                'add notes to the Verse clip for the remaining 2 bars',
                /cannot enforce/i,
            ],
            [
                'hedged relative bar count (in roughly the first)',
                'add notes to the Verse clip in roughly the first 2 bars',
                /cannot enforce/i,
            ],
            [
                'hedged relative bar count (for about the first)',
                'add notes to the Verse clip for about the first 2 bars',
                /cannot enforce/i,
            ],
            ['relative bar count (through)', 'add notes to the Verse clip through the first 2 bars', /cannot enforce/i],
            ['relative bar count (inside)', 'add notes to the Verse clip inside the first 2 bars', /cannot enforce/i],
            ['relative bar count (within)', 'add notes to the Verse clip within the first 2 bars', /cannot enforce/i],
            ['hedged bar count', 'add notes to the Verse clip in roughly 2 bars', /cannot enforce/i],
            ['hedged clock time', 'add notes to the Verse clip at about 30 seconds', /cannot enforce/i],
            ['approx sign clock time', 'add notes to the Verse clip at ~30 seconds', /cannot enforce/i],
            ['point beat position', 'add notes to the Verse clip at beat 4', /cannot enforce/i],
            ['clock time position', 'add notes to the Verse clip at 1:30', /cannot enforce/i],
            ['quoted bar position (at)', 'add notes to the Verse clip at "bar 2"', /cannot enforce/i],
            ['quoted bar position (in)', 'add notes to the Verse clip in "bar 2"', /cannot enforce/i],
            ['quoted bar position (in the)', 'add notes to the Verse clip in "the bar 2"', /cannot enforce/i],
            ['quoted bar range (in)', 'add notes to the Verse clip in "bars 1 to 2"', /cannot enforce/i],
            ['quoted bar range (in the)', 'add notes to the Verse clip in "the bars 1 to 2"', /cannot enforce/i],
            ['quoted relative count (first)', 'add notes to the Verse clip in "first 2 bars"', /cannot enforce/i],
            [
                'quoted relative count (the first)',
                'add notes to the Verse clip in "the first 2 bars"',
                /cannot enforce/i,
            ],
            ['quoted anchor (the end)', 'add notes to the Verse clip in "the end"', /cannot enforce/i],
            ['quoted bar position (on)', 'add notes to the Verse clip on "bar 2"', /cannot enforce/i],
            ['inverted bar range', 'add notes to the Verse clip from bar 3 to bar 1', /cannot enforce/i],
            ['unknown section', 'add notes to the Verse clip in the Chorus', /cannot enforce/i],
        ])('refuses %s ("%s") with %s', (_label, prompt, expectedReason) => {
            // Note at beat 4 sits inside bar 2, so exclusion checks must fire on the phrasing itself.
            const result = groundBridge(prompt, [addNotesCall('clip-verse', [note(4, 1, 60, 100)])]);
            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
                    reason: expect.stringMatching(expectedReason),
                })
            );
        });

        it.each([
            'add notes to the Verse clip in "Chorus"',
            'add notes to the Verse clip in "the Chorus"',
            'add notes to the Verse clip in "the second Chorus"',
        ])('refuses quoted section name "%s" when no command takes a name argument', (prompt) => {
            const context = makeContext({
                sections: [
                    { id: 'sec-chorus-1', name: 'Chorus', startBeat: 0, endBeat: 4 },
                    ...(prompt.includes('second')
                        ? [{ id: 'sec-chorus-2', name: 'Chorus', startBeat: 8, endBeat: 12 }]
                        : []),
                ],
            });
            const result = groundBridge(prompt, [addNotesCall('clip-verse', [note(12, 1, 60, 100)])], context);
            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual(expect.objectContaining({ name: 'addNotes' }));
        });

        it('refuses quoted "the Verse 2" section after "in"', () => {
            const context = makeContext({
                sections: [{ id: 'sec-verse-2', name: 'Verse 2', startBeat: 0, endBeat: 4 }],
            });
            const result = groundBridge(
                'add notes to the Verse clip in "the Verse 2"',
                [addNotesCall('clip-verse', [note(12, 1, 60, 100)])],
                context
            );
            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual(expect.objectContaining({ name: 'addNotes' }));
        });

        it.each([
            [
                'through the first 2 bars',
                'Set Drums to -3 dB and through the first 2 bars, add notes to the Verse clip',
            ],
            ['within the first 2 bars', 'Set Drums to -3 dB and within the first 2 bars, add notes to the Verse clip'],
            ['inside the first 2 bars', 'Set Drums to -3 dB and inside the first 2 bars, add notes to the Verse clip'],
            [
                'throughout the first 2 bars',
                'Set Drums to -3 dB and throughout the first 2 bars, add notes to the Verse clip',
            ],
            ['for the first 2 bars', 'Set Drums to -3 dB and for the first 2 bars, add notes to the Verse clip'],
            ['not in bar 2', 'Set Drums to -3 dB, not in bar 2, add notes to the Verse clip'],
            ['instead of in bar 2', 'Set Drums to -3 dB, instead of in bar 2, add notes to the Verse clip'],
            ['skip bar 2', 'Set Drums to -3 dB, skip bar 2, add notes to the Verse clip'],
            ['anywhere but in bar 2', 'Set Drums to -3 dB, anywhere but in bar 2, add notes to the Verse clip'],
            ['everywhere but bar 2', 'Set Drums to -3 dB, everywhere but bar 2, add notes to the Verse clip'],
            ['everywhere but, in bar 2', 'Set Drums to -3 dB, everywhere but, in bar 2, add notes to the Verse clip'],
            ['everywhere, but in bar 2', 'Set Drums to -3 dB, everywhere, but in bar 2, add notes to the Verse clip'],
            [
                'everywhere except in bar 2',
                'Set Drums to -3 dB, everywhere except in bar 2, add notes to the Verse clip',
            ],
        ])('attaches standalone preceding clause "%s" to addNotes and refuses it', (_label, prompt) => {
            const result = groundBridge(prompt, [
                { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                addNotesCall('clip-verse', [note(4, 1, 60, 100)]),
            ]);
            expect(result.actions.some((action) => action.type === 'addNotes')).toBe(false);
            expect(result.rejections).toContainEqual(expect.objectContaining({ name: 'addNotes' }));
        });

        it.each([
            ['Break, Pt 2', 'Set Drums to -3 dB, in the Break, Pt 2, add notes to the Verse clip'],
            ['Intro and Verse', 'Set Drums to -3 dB and in the Intro and Verse, add notes to the Verse clip'],
        ])('attaches multi-clause section "%s" after an earlier command to addNotes', (sectionName, prompt) => {
            const context = makeContext({
                sections: [{ id: 'sec-multi', name: sectionName, startBeat: 0, endBeat: 4 }],
            });
            const admitted = groundBridge(
                prompt,
                [
                    { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                    addNotesCall('clip-verse', [note(0, 1, 60, 100)]),
                ],
                context
            );
            expect(admitted.rejections.filter((rejection) => rejection.name === 'addNotes')).toEqual([]);
            expect(admitted.actions.some((action) => action.type === 'addNotes')).toBe(true);

            const refused = groundBridge(
                prompt,
                [
                    { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                    addNotesCall('clip-verse', [note(12, 1, 60, 100)]),
                ],
                context
            );
            expect(refused.actions.some((action) => action.type === 'addNotes')).toBe(false);
            expect(refused.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
                    reason: expect.stringMatching(/outside the requested range of beats 0 to 4/i),
                })
            );
        });

        it('honors section "Verse 2" even when a clip is named "Verse"', () => {
            const context = makeContext({
                sections: [{ id: 'sec-verse-2', name: 'Verse 2', startBeat: 0, endBeat: 4 }],
            });

            const admitted = groundBridge(
                'in the Verse 2, add notes to the Verse clip',
                [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
                context
            );
            expect(admitted.rejections).toEqual([]);
            expect(admitted.actions).toHaveLength(1);

            const refused = groundBridge(
                'in the Verse 2, add notes to the Verse clip',
                [addNotesCall('clip-verse', [note(12, 1, 60, 100)])],
                context
            );
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
                    reason: expect.stringMatching(/outside the requested range of beats 0 to 4/i),
                })
            );

            const excludedWithIn = groundBridge(
                'Set Drums to -3 dB, everywhere but in the Verse 2, add notes to the Verse clip',
                [
                    { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                    addNotesCall('clip-verse', [note(0, 1, 60, 100)]),
                ],
                context
            );
            expect(excludedWithIn.actions.some((action) => action.type === 'addNotes')).toBe(false);
            expect(excludedWithIn.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
                    reason: expect.stringMatching(/negated or excluded/i),
                })
            );

            const excludedBare = groundBridge(
                'everywhere but the Verse 2, add notes to the Verse clip',
                [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
                context
            );
            expect(excludedBare.actions).toEqual([]);
            expect(excludedBare.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
                    reason: expect.stringMatching(/cannot enforce|negated or excluded/i),
                })
            );
        });

        it('refuses an ambiguous duplicate Chorus section', () => {
            const context = makeContext({
                sections: [
                    { id: 'sec-1', name: 'Chorus', startBeat: 0, endBeat: 4 },
                    { id: 'sec-2', name: 'Chorus', startBeat: 8, endBeat: 12 },
                ],
            });
            const result = groundBridge(
                'add notes to the Verse clip in the Chorus',
                [addNotesCall('clip-verse', [note(0, 1, 60, 100)])],
                context
            );
            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual(expect.objectContaining({ name: 'addNotes' }));
        });
    });

    it('enforces distinct ranges on two addNotes clauses in one prompt', () => {
        const context = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({ id: 'clip-verse', name: 'Verse', startBeat: 0, endBeat: 16 }),
                    makeClip({ id: 'clip-bridge', name: 'Bridge', startBeat: 0, endBeat: 16 }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const prompt = 'add notes to the Verse clip in bars 1 to 2 and add notes to the Bridge clip in bars 3 to 4';

        const admitted = groundBridge(
            prompt,
            [addNotesCall('clip-verse', [note(0, 1, 60, 100)]), addNotesCall('clip-bridge', [note(8, 1, 60, 100)])],
            context
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(2);

        const swapped = groundBridge(
            prompt,
            [addNotesCall('clip-verse', [note(8, 1, 60, 100)]), addNotesCall('clip-bridge', [note(0, 1, 60, 100)])],
            context
        );
        expect(swapped.actions).toEqual([]);
        expect(swapped.rejections).toHaveLength(2);
    });
});
