import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { type ToolCallResult } from '../../../transformers/toolCallParser';
import { groundCompiledCommandBatch } from '../../groundCompiledCommandBatch';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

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

function note(startBeat: number, duration = 1, pitch = 60, velocity = 100) {
    return { pitch, startBeat, duration, velocity };
}

function addNotesCall(clipId: string, notes: ReturnType<typeof note>[]): ToolCallResult {
    return { name: 'addNotes', arguments: { clipId, notes } };
}

function groundBridge(prompt: string, calls: readonly ToolCallResult[], context = makeContext()) {
    return bridgeGroundedLlmToolCalls({ calls, context, prompt });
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
});

afterEach(() => {
    transportStore.set(defaultTransportState);
    timeSignatureMapStore.set({ changes: [] });
});

describe('addNotes stated range grounding (#9056)', () => {
    it('refuses a note at beat 12 when the request asks for only bars 1 to 2 even if plan.scope.targetRanges lies', () => {
        const result = groundBatch(
            'add notes to the Verse clip only in bars 1 to 2',
            [addNotesCall('clip-verse', [note(12, 1)])],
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

    it.each([
        ['in bars 1 to 2', [note(0, 1), note(4, 4)], [note(8, 1)], 'beats 0 to 8'],
        ['at bar 2', [note(4, 1), note(6, 2)], [note(3, 1), note(7, 2), note(8, 1)], 'beats 4 to 8'],
        ['in bar 2', [note(4, 4)], [note(0, 1), note(8, 1)], 'beats 4 to 8'],
        ['from beat 0 to beat 8', [note(0, 4), note(4, 4)], [note(7, 2), note(8, 1)], 'beats 0 to 8'],
    ])('honors "%s" for admitted and refused notes', (phrase, allowedNotes, rejectedNotes) => {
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
                    reason: expect.stringMatching(/outside the requested range/i),
                })
            );
        }
    });

    it('honors a named section range such as "in the Chorus"', () => {
        const context = makeContext({
            sections: [{ id: 'sec-chorus', name: 'Chorus', startBeat: 8, endBeat: 12 }],
        });
        const prompt = 'add notes to the Verse clip in the Chorus';

        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(8, 4)])], context);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const before = groundBridge(prompt, [addNotesCall('clip-verse', [note(7, 1)])], context);
        expect(before.actions).toEqual([]);
        expect(before.rejections[0]?.reason).toMatch(/outside the requested range/i);

        const past = groundBridge(prompt, [addNotesCall('clip-verse', [note(11, 2)])], context);
        expect(past.actions).toEqual([]);
        expect(past.rejections[0]?.reason).toMatch(/outside the requested range/i);
    });

    it.each([
        'add notes to the Verse clip, only in bars 1 to 2',
        'add notes to the Verse clip, but only in bars 1 to 2',
        'In bars 1 to 2, add notes to the Verse clip',
    ])('honors positive phrasing "%s"', (prompt) => {
        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(4, 4)])]);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(8, 1)])]);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/outside the requested range/i);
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
            [addNotesCall('clip-verse', [note(0, 4), note(4, 4)])],
            context
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const spanning = groundBridge(
            'add notes to the Verse clip in bars 3 to 4',
            [addNotesCall('clip-verse', [note(7, 2)])],
            context
        );
        expect(spanning.actions).toEqual([]);
        expect(spanning.rejections[0]?.reason).toMatch(/outside the requested range/i);

        const past = groundBridge(
            'add notes to the Verse clip in bars 3 to 4',
            [addNotesCall('clip-verse', [note(8, 1)])],
            context
        );
        expect(past.actions).toEqual([]);

        const wrongBars = groundBridge(
            'add notes to the Verse clip only in bars 1 to 2',
            [addNotesCall('clip-verse', [note(0, 1)])],
            context
        );
        expect(wrongBars.actions).toEqual([]);
        expect(wrongBars.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);
    });

    it('accounts for midiOffsetBeats on a slipped clip', () => {
        const context = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [makeClip({ startBeat: 8, endBeat: 24, midiOffsetBeats: 4 })]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });
        const prompt = 'add notes to the Verse clip in bars 3 to 4';

        // media 4..5 sounds at project 8..9 (inside bars 3..4 = [8, 16))
        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(4, 1)])], context);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        // media 12..13 sounds at project 16..17 (outside [8, 16))
        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(12, 1)])], context);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+16\b.*outside.*beats?\s+8\s+to\s+16\b/i);
    });

    it('checks every sounding pass of a looped clip', () => {
        const context = makeContext({
            tracks: [
                makeTrack('track-lead', 'Lead', 'midi', [
                    makeClip({ startBeat: 0, endBeat: 16, loopEnabled: true, loopLength: 4 }),
                ]),
                makeTrack('master', 'Master', 'master', []),
            ],
        });

        const refused = groundBridge(
            'add notes to the Verse clip only in bars 1 to 2',
            [addNotesCall('clip-verse', [note(0, 1)])],
            context
        );
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);

        const admitted = groundBridge(
            'add notes to the Verse clip in bars 1 to 4',
            [addNotesCall('clip-verse', [note(0, 1)])],
            context
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);
    });

    it('projects trimmed-phase passes for an anchored looped clip', () => {
        const context = makeContext({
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

        // Media beat 2 sounds on pass 0 at project beat 2..3 and repeats on pass 1 at 6..7.
        // In bars 1 to 2 ([0, 8)), both 2..3 and 6..7 fit.
        const admitted = groundBridge(
            'add notes to the Verse clip in bars 1 to 2',
            [addNotesCall('clip-verse', [note(2, 1)])],
            context
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        // Media beat 0 sounds at project beat 4..5 and repeats at project beat 8..9 (outside bars 1 to 2!).
        const refused = groundBridge(
            'add notes to the Verse clip in bars 1 to 2',
            [addNotesCall('clip-verse', [note(0, 1)])],
            context
        );
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+8\b.*outside.*beats?\s+0\s+to\s+8\b/i);
    });

    it('uses the tempo/meter map via getBarStartBeat for non-4/4 meter changes', () => {
        // Bar 1 in 3/4 = [0, 3), Bar 2 in 4/4 = [3, 7)
        setMeter([3, 4], [{ beat: 3, numerator: 4, denominator: 4 }]);
        const context = makeContext({ timeSignature: [3, 4] });
        const prompt = 'add notes to the Verse clip in bar 2';

        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(3, 4)])], context);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(7, 1)])], context);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/beats?\s+7\b.*outside.*beats?\s+3\s+to\s+7\b/i);
    });

    it('admits fullwidth digits via NFKC normalization', () => {
        const prompt = 'add notes to the Verse clip in bars \uFF11 to \uFF12';
        const admitted = groundBridge(prompt, [addNotesCall('clip-verse', [note(4, 1)])]);
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(1);

        const refused = groundBridge(prompt, [addNotesCall('clip-verse', [note(8, 1)])]);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections[0]?.reason).toMatch(/outside the requested range/i);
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
            ['duration without place opener', 'add notes to the Verse clip for 2 beats', makeContext()],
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
            const result = groundBridge(prompt, [addNotesCall('clip-verse', [note(12, 1)])], context);
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });

        it('ignores a range belonging to another command clause in a compound request', () => {
            const result = groundBridge(
                'Set Drums to -3 dB in Chorus and add notes to the Verse clip',
                [
                    { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
                    addNotesCall('clip-verse', [note(12, 1)]),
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
                    addNotesCall('clip-verse', [note(12, 1)]),
                ]
            );

            expect(result.actions.some((action) => action.type === 'addNotes')).toBe(true);
            expect(result.rejections.filter((rejection) => rejection.name === 'addNotes')).toEqual([]);
        });
    });

    describe('fail-closed cases', () => {
        it.each([
            ['multiple bar places', 'add notes to the Verse clip in bars 1 to 2 and bar 4'],
            ['range with negated second bar', 'add notes to the Verse clip in bars 1 to 2, not bar 2'],
            ['outside range', 'add notes to the Verse clip outside bars 1 to 2'],
            ['except range', 'add notes to the Verse clip except in bar 2'],
            ['not in bar', 'add notes to the Verse clip not in bar 2'],
            ['everywhere but in bar', 'add notes to the Verse clip everywhere but in bar 2'],
            ['contraction negation', "don't add notes to the Verse clip in bar 2"],
            ['out-of-range bar', 'add notes to the Verse clip in bar 99'],
            ['spelled bar number', 'add notes to the Verse clip in bar two'],
            ['relative bar count', 'add notes to the Verse clip in the first 2 bars'],
            ['point beat position', 'add notes to the Verse clip at beat 4'],
            ['clock time position', 'add notes to the Verse clip at 1:30'],
            ['quoted bar position', 'add notes to the Verse clip at "bar 2"'],
            ['inverted bar range', 'add notes to the Verse clip from bar 3 to bar 1'],
            ['unknown section', 'add notes to the Verse clip in the Chorus'],
        ])('refuses %s ("%s") cleanly', (_label, prompt) => {
            const result = groundBridge(prompt, [addNotesCall('clip-verse', [note(0, 1)])]);
            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual(
                expect.objectContaining({
                    name: 'addNotes',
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
                [addNotesCall('clip-verse', [note(0, 1)])],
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
            [addNotesCall('clip-verse', [note(0, 1)]), addNotesCall('clip-bridge', [note(8, 1)])],
            context
        );
        expect(admitted.rejections).toEqual([]);
        expect(admitted.actions).toHaveLength(2);

        const swapped = groundBridge(
            prompt,
            [addNotesCall('clip-verse', [note(8, 1)]), addNotesCall('clip-bridge', [note(0, 1)])],
            context
        );
        expect(swapped.actions).toEqual([]);
        expect(swapped.rejections).toHaveLength(2);
    });
});
