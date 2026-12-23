import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { type ProjectContext } from '../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../agentReference/bridgeGroundedLlmToolCalls';
import { getApplicationProtectedObjects } from '../agentReference/getApplicationProtectedObjects';
import { getCompiledTargetProtectedIds } from '../agentReference/getCompiledTargetProtectedIds';
import { readExplicitProtections } from '../agentReference/readExplicitProtections';
import { compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';

registerDeviceEnginePorts();

/**
 * One level change stated once for a coordinated list of named tracks.
 *
 * "Turn the Drums and the Bass down 3 dB" names two faders and one figure in a
 * single clause. The figure belongs to every member of the list under the same
 * unit, direction and absolute-or-relative reading a single target gets, and
 * each member has to resolve on its own whole name: a list that leaves one
 * member unresolved or ambiguous authorizes nothing, and the model's calls must
 * be exactly the listed tracks with exactly the stated figure.
 *
 * A list adds no grammar a single track lacks: the clause read with the list as
 * one track must already ground on that track, so a wording refused for one
 * track is refused for several.
 *
 * Any other clause that names a list member, for whatever control or purpose,
 * refuses the whole list: the list never decides which of its members such a
 * clause leaves to the stated change. A clause naming only tracks outside the
 * list leaves it to ground, and those tracks keep their own protections.
 */

type ProjectTrack = ProjectContext['tracks'][number];
type ProviderCalls = Parameters<typeof bridgeGroundedLlmToolCalls>[0]['calls'];

const NOT_GROUNDED = 'Provider action is not grounded in the user request';

function gainRejection(index: number, reason: string = NOT_GROUNDED) {
    return { index, name: 'setTrackGain', reason };
}

function gainRejectionsOf(count: number) {
    return Array.from({ length: count }, (_, index) => gainRejection(index));
}

function createTrack({
    id,
    name,
    kind = 'audio',
    clips = [],
}: {
    id: string;
    name: string;
    kind?: ProjectTrack['kind'];
    clips?: ProjectTrack['clips'];
}): ProjectTrack {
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
        outputId: kind === 'master' ? 'hw_out' : 'master',
        clipCount: clips.length,
        deviceCount: 0,
        clips,
        devices: [],
        sends: [],
    };
}

const drums = createTrack({ id: 'track-drums', name: 'Drums' });
const bass = createTrack({ id: 'track-bass', name: 'Bass' });
const bassDi = createTrack({ id: 'track-bass-di', name: 'Bass DI' });
const bassCommaDi = createTrack({ id: 'track-bass-comma-di', name: 'Bass, DI' });
const rockAndRoll = createTrack({ id: 'track-rock-and-roll', name: 'Rock and Roll' });
const keys = createTrack({ id: 'track-keys', name: 'Keys', kind: 'midi' });
const vocals = createTrack({ id: 'track-vocals', name: 'Vocals' });
const drumBus = createTrack({ id: 'track-drum-bus', name: 'Drum Bus', kind: 'bus' });
const master = createTrack({ id: 'master', name: 'Master', kind: 'master' });

const projectContext: ProjectContext = {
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
    masterGain: 0.8,
    tracks: [drums, bass, bassDi, keys, vocals, drumBus, master],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

/** The fixture with a second track whose whole name is also "Bass". */
const projectWithTwoBassTracks: ProjectContext = {
    ...projectContext,
    tracks: [...projectContext.tracks, createTrack({ id: 'track-bass-2', name: 'Bass' })],
};

const projectWithQuotedOverlap: ProjectContext = {
    ...projectContext,
    tracks: [...projectContext.tracks.filter((track) => track.id !== bassDi.id), bassCommaDi, rockAndRoll],
};

/** The fixture with a VCA group named "Strings": a project reference that names no track. */
const projectWithStringsGroup: ProjectContext = {
    ...projectContext,
    vcaGroups: [{ id: 'vca-strings', name: 'Strings', gain: 1, muted: false, trackIds: [keys.id] }],
};

function bridge(calls: ProviderCalls, prompt: string, context: ProjectContext = projectContext) {
    return bridgeGroundedLlmToolCalls({ calls, prompt, context, markerSignatures: [], sectionSignatures: [] });
}

function gainCall(trackId: string, value: Record<string, number>): ProviderCalls[number] {
    return { name: 'setTrackGain', arguments: { trackId, ...value } };
}

function gainAction(trackId: string, value: Record<string, number>) {
    return { type: 'setTrackGain', payload: { trackId, ...value } };
}

function groundedGainAction(track: ProjectTrack, value: Record<string, number>) {
    return {
        type: 'setTrackGain',
        payload: {
            trackId: track.id,
            ...value,
            expectedGain: track.gain,
            automationRecordingPolicy: 'suppressed',
        },
    };
}

function defaultGainValue(): Record<string, number> {
    return { deltaDb: -3 };
}

function compileGainList(
    prompt: string,
    tracks: ProjectTrack[],
    context: ProjectContext = projectContext,
    valueFor: (track: ProjectTrack) => Record<string, number> = defaultGainValue
) {
    const compiled = compileArbitraryCommandList({
        context,
        revision: 'revision-coordinated-level',
        calls: [
            {
                name: 'command.batch.propose',
                arguments: {
                    plan: {
                        semantic: { classification: 'simple', uncertainty: [] },
                        objective: prompt,
                        constraints: [],
                        scope: {
                            targetIds: tracks.map((track) => track.id),
                            targetRanges: [],
                            protectedTargetIds: [],
                            protectedRanges: [],
                        },
                        capabilityIds: [],
                        assetIds: [],
                        alternatives: [],
                        validationStrategy: [],
                        stoppingConditions: [],
                    },
                    list: {
                        schemaVersion: 1,
                        items: tracks.map((track) => ({
                            id: track.id,
                            name: 'setTrackGain',
                            arguments: valueFor(track),
                            selector: {
                                targetArgument: 'trackId',
                                entity: 'track',
                                where: { name: track.name },
                                quantity: { unit: 'targets', exactly: 1 },
                            },
                        })),
                    },
                },
            },
        ],
    });
    if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
        throw new Error(`Expected the list to compile: ${JSON.stringify(compiled)}`);
    }
    return compiled.compilerEvidence;
}

function bridgeCompiledGainList(
    prompt: string,
    tracks: ProjectTrack[],
    context: ProjectContext = projectContext,
    valueFor: (track: ProjectTrack) => Record<string, number> = defaultGainValue
) {
    const compilerEvidence = compileGainList(prompt, tracks, context, valueFor);
    return bridgeGroundedLlmToolCalls({
        calls: compilerEvidence.commands,
        compilerEvidence,
        context,
        projectRevision: 'revision-coordinated-level',
        prompt,
    });
}

function groundGainList(
    prompt: string,
    tracks: ProjectTrack[],
    context: ProjectContext = projectContext,
    compiled = false,
    card: Partial<Parameters<typeof groundCompiledCommandBatch>[0]> = {}
) {
    const compilerEvidence = compiled ? compileGainList(prompt, tracks, context) : undefined;
    return groundCompiledCommandBatch({
        toolCalls: compilerEvidence?.commands ?? tracks.map((track) => gainCall(track.id, { deltaDb: -3 })),
        compilerEvidence,
        context,
        prompt,
        projectRevision: 'revision-coordinated-level',
        workflowCapabilityId: undefined,
        selectedCompilations: [],
        transformCommands: [],
        transformTargetIds: [],
        creativeAuthority: undefined,
        providerProposal: null,
        ...card,
    });
}

describe('one level change stated for a coordinated list of named tracks', () => {
    it('refuses a missing quoted protected owner after an astral name on direct and compiled routes', () => {
        const emojiDrums = createTrack({ id: 'track-emoji-drums', name: '🥁 Drums' });
        const context = { ...projectContext, tracks: [emojiDrums, bass] };
        const prompt = 'turn "🥁 Drums" down 3 dB; leave the fader of "Bass Amp" alone';

        expect(bridge([gainCall(emojiDrums.id, { deltaDb: -3 })], prompt, context)).toMatchObject({
            actions: [],
            rejections: [expect.objectContaining({ reason: expect.stringContaining('Bass Amp') })],
        });
        for (const compiled of [false, true]) {
            expect(groundGainList(prompt, [emojiDrums], context, compiled)).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('Bass Amp'),
            });
        }
    });

    it.each(['overall level', 'Overall level', 'Overall Level', 'OVERALL LEVEL'])(
        'grounds a valid cut beside conventional %s at either clause position',
        (quality) => {
            for (const prompt of [
                `turn the Drums down 3 dB; keep the ${quality} the same`,
                `keep the ${quality} the same; turn the Drums down 3 dB`,
            ]) {
                expect(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt)).toMatchObject({
                    rejections: [],
                    actions: [gainAction(drums.id, { deltaDb: -3 })],
                });
                expect(groundGainList(prompt, [drums], projectContext).status).toBe('grounded');
            }
        }
    );

    it.each([
        ['turn the Drums and the Bass down 3 dB'],
        ['turn Drums and Bass down 3 dB'],
        ['lower Drums and Bass by 3 dB'],
        ['please lower Drums and Bass by 3 dB'],
    ])('grounds "%s" on every listed track', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it.each([['set Drums, Bass and Keys volume to -6 dB'], ['set Drums, Bass, and Keys volume to -6 dB']])(
        'grounds an absolute level stated once for the three-member list "%s"',
        (prompt) => {
            const result = bridge(
                [
                    gainCall(drums.id, { gainDb: -6 }),
                    gainCall(bass.id, { gainDb: -6 }),
                    gainCall(keys.id, { gainDb: -6 }),
                ],
                prompt
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(drums.id, { gainDb: -6 }),
                gainAction(bass.id, { gainDb: -6 }),
                gainAction(keys.id, { gainDb: -6 }),
            ]);
        }
    );

    it('grounds an upward change stated for both members of a list', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: 2 }), gainCall(bass.id, { deltaDb: 2 })],
            'turn both Drums and Bass up 2 dB'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: 2 }), gainAction(bass.id, { deltaDb: 2 })]);
    });

    it.each(['turn Drums and track-bass down 3 dB', 'turn track-bass and Drums down 3 dB'])(
        'binds one shared decibel figure to each whole name or ID in "%s"',
        (prompt) => {
            const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(drums.id, { deltaDb: -3 }),
                gainAction(bass.id, { deltaDb: -3 }),
            ]);
        }
    );

    it.each([
        'turn "Drums" and "Bass" down 3dB',
        'turn “Drums” and “Bass” down 3dB',
        'set "Drums", "Bass", and "Keys" volume to -6 dB',
    ])('binds each complete quoted list member in "%s"', (prompt) => {
        const targets = prompt.startsWith('set ') ? [drums, bass, keys] : [drums, bass];
        const value: Record<string, number> = prompt.startsWith('set ') ? { gainDb: -6 } : { deltaDb: -3 };
        const result = bridge(
            targets.map((track) => gainCall(track.id, value)),
            prompt
        );
        const compiled = prompt.startsWith('set ') ? null : bridgeCompiledGainList(prompt, targets);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual(targets.map((track) => gainAction(track.id, value)));
        if (compiled) {
            expect(compiled.rejections).toEqual([]);
            expect(compiled.actions).toEqual(targets.map((track) => gainAction(track.id, value)));
        }
    });

    it.each(['turn "Drums" and "Bass DI" down 3dB', 'turn "Drums" and "Strings" down 3dB'])(
        'refuses a quoted member outside the complete requested set in "%s"',
        (prompt) => {
            const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt);
            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(2);
        }
    );

    it('refuses a quoted member that resolves to two tracks', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn "Drums" and "Bass" down 3dB',
            projectWithTwoBassTracks
        );
        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(2);
    });

    it.each([
        ['turn Drums and "Bass, DI" down 3 dB', bassCommaDi],
        ['turn Drums and "Rock and Roll" down 3 dB', rockAndRoll],
    ])('binds a quoted member containing a separator as one exact target in "%s"', (prompt, quotedTrack) => {
        const tracks = [drums, quotedTrack];
        const calls = tracks.map((track) => gainCall(track.id, { deltaDb: -3 }));
        const expected = tracks.map((track) => gainAction(track.id, { deltaDb: -3 }));
        const expectedGrounded = tracks.map((track) => groundedGainAction(track, { deltaDb: -3 }));
        const direct = bridge(calls, prompt, projectWithQuotedOverlap);
        const atomicDirect = groundGainList(prompt, tracks, projectWithQuotedOverlap);
        const atomicCompiled = groundGainList(prompt, tracks, projectWithQuotedOverlap, true);
        const missing = groundGainList(prompt, [drums], projectWithQuotedOverlap);

        expect(direct.rejections).toEqual([]);
        expect(direct.actions).toEqual(expected);
        expect(atomicDirect.status).toBe('grounded');
        if (atomicDirect.status === 'grounded') {
            expect(atomicDirect.actions).toEqual(expectedGrounded);
        }
        expect(atomicCompiled.status).toBe('grounded');
        if (atomicCompiled.status === 'grounded') {
            expect(atomicCompiled.actions).toEqual(expectedGrounded);
        }
        expect(missing.status).toBe('rejected');
    });

    it('grounds a list beside a single-track level change in the same request', () => {
        const result = bridge(
            [
                gainCall(vocals.id, { deltaDb: 1 }),
                gainCall(drums.id, { deltaDb: -3 }),
                gainCall(bass.id, { deltaDb: -3 }),
            ],
            'turn Vocals up 1 dB and turn the Drums and the Bass down 3 dB'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            gainAction(vocals.id, { deltaDb: 1 }),
            gainAction(drums.id, { deltaDb: -3 }),
            gainAction(bass.id, { deltaDb: -3 }),
        ]);
    });

    it('reads no list where the later member states its own percent level', () => {
        const result = bridge(
            [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
            'set the volume to 75% on Vocals, Drums to 60%'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 }), gainAction(drums.id, { gain: 0.6 })]);
    });

    it.each(['set the volume to 75% on Vocals, Drums to 60%', 'set Vocals volume to 75%, Drums to 60%'])(
        'refuses a Drums call carrying the figure "%s" gives Vocals',
        (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
            expect(result.rejections).toEqual([
                { index: 1, name: 'setTrackGain', reason: 'Provider value gain does not match the user request' },
            ]);
        }
    );

    it.each([
        'set the volume to 75% on Vocals, Drums 60%',
        'set Vocals volume to 75%, Drums 60%',
        'set the volume to 75% on Vocals, 60% on Drums',
    ])('grounds no Drums call carrying the figure "%s" gives Vocals', (prompt) => {
        const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.75 })], prompt);

        expect(result.actions).not.toContainEqual(gainAction(drums.id, { gain: 0.75 }));
    });

    it('grounds the list through a compiled command list', () => {
        const prompt = 'turn the Drums and the Bass down 3 dB';
        const result = bridgeCompiledGainList(prompt, [drums, bass]);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it('applies the single-target reading rules to every member', () => {
        const prompt = 'turn the Drums and the Bass down 3 dB';

        const wrongDirection = bridge([gainCall(drums.id, { deltaDb: 3 }), gainCall(bass.id, { deltaDb: 3 })], prompt);
        const asDestination = bridge([gainCall(drums.id, { gainDb: -3 }), gainCall(bass.id, { gainDb: -3 })], prompt);
        const asAmplitude = bridge([gainCall(drums.id, { gain: 0.6 }), gainCall(bass.id, { gain: 0.6 })], prompt);

        expect(wrongDirection.actions).toEqual([]);
        expect(asDestination.actions).toEqual([]);
        expect(asAmplitude.actions).toEqual([]);
    });

    it.each([
        ['set Drums to -6 dB', { gainDb: -6 }],
        ['Drums up 2 dB', { deltaDb: 2 }],
    ])('grounds the single track worded as "%s"', (prompt, value) => {
        const result = bridge([gainCall(drums.id, value)], prompt);

        expect(result.actions).toEqual([gainAction(drums.id, value)]);
    });

    it('grounds a list worded "set ... to" as it grounds the same list worded with volume, and holds it to every member', () => {
        const prompt = 'set Drums, Bass and Keys to -6 dB';
        const value = { gainDb: -6 };

        const complete = bridge(
            [drums, bass, keys].map((track) => gainCall(track.id, value)),
            prompt
        );
        const missingMember = bridge(
            [drums, bass].map((track) => gainCall(track.id, value)),
            prompt
        );
        const differingMember = bridge(
            [gainCall(drums.id, value), gainCall(bass.id, value), gainCall(keys.id, { gainDb: -3 })],
            prompt
        );

        expect(complete.actions).toEqual([drums, bass, keys].map((track) => gainAction(track.id, value)));
        expect(missingMember.actions).toEqual([]);
        expect(differingMember.actions).toEqual([]);
    });

    describe.each([
        ['both Drums and Bass up 2 dB', [drums, bass], { deltaDb: 2 }],
        ['Drums, Keys and Bass up 2 dB', [drums, keys, bass], { deltaDb: 2 }],
        ['Drums and Bass down 3 dB', [drums, bass], { deltaDb: -3 }],
        ['Keys and Drums up 2 dB', [keys, drums], { deltaDb: 2 }],
        ['please Drums and Bass up 2 dB', [drums, bass], { deltaDb: 2 }],
    ])('the up/down list "%s"', (prompt, members, value) => {
        it('grounds a change for every member it lists', () => {
            const result = bridge(
                members.map((track) => gainCall(track.id, value)),
                prompt
            );

            expect(result.actions).toEqual(members.map((track) => gainAction(track.id, value)));
        });

        it('never grounds a change for only some of its members', () => {
            const subsets = members.map((_, omitted) => members.filter((__, index) => index !== omitted));
            const singles = members.map((track) => [track]);

            for (const subset of [...subsets, ...singles]) {
                const result = bridge(
                    subset.map((track) => gainCall(track.id, value)),
                    prompt
                );

                expect(result.actions).toEqual([]);
            }
        });
    });

    it('grounds nothing, whole or in part, for an up/down list "both" cannot join', () => {
        const prompt = 'both Drums, Keys and Bass up 2 dB';
        const value = { deltaDb: 2 };

        const whole = bridge(
            [drums, keys, bass].map((track) => gainCall(track.id, value)),
            prompt
        );
        const lastMember = bridge([gainCall(bass.id, value)], prompt);

        expect(whole.actions).toEqual([]);
        expect(lastMember.actions).toEqual([]);
    });

    it('never grounds the tail of a "both" list whose head clause is unread', () => {
        const prompt = 'turn both Drums, Bass and Keys down 3 dB';
        const value = { deltaDb: -3 };

        const tail = bridge(
            [bass, keys].map((track) => gainCall(track.id, value)),
            prompt
        );
        const whole = bridge(
            [drums, bass, keys].map((track) => gainCall(track.id, value)),
            prompt
        );

        expect(tail.actions).toEqual([]);
        expect(whole.actions).toEqual([]);
    });

    it('holds an up/down list to one figure for every member', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: 2 }), gainCall(bass.id, { deltaDb: 3 })],
            'Drums and Bass up 2 dB'
        );

        expect(result.actions).toEqual([]);
    });
});

describe('a coordinated level list refuses calls that do not match it exactly', () => {
    const prompt = 'turn the Drums and the Bass down 3 dB';

    it('refuses a call for a track the list does not name', () => {
        const result = bridge(
            [
                gainCall(drums.id, { deltaDb: -3 }),
                gainCall(bass.id, { deltaDb: -3 }),
                gainCall(keys.id, { deltaDb: -3 }),
            ],
            prompt
        );

        expect(result.actions).toEqual([]);
    });

    it('refuses calls that leave a listed track out', () => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([{ name: 'setTrackGain', reason: NOT_GROUNDED }]);
    });

    it('refuses every compiled call when the last listed track has none', () => {
        const result = bridgeCompiledGainList('turn the Drums, Bass and Keys down 3 dB', [drums, bass]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(2));
    });

    it('refuses every call when the listed tracks are given different values', () => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -2 })], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { index: 0, name: 'setTrackGain', reason: NOT_GROUNDED },
            { index: 1, name: 'setTrackGain', reason: NOT_GROUNDED },
        ]);
    });

    it('refuses the same track called twice in place of the second member', () => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(drums.id, { deltaDb: -3 })], prompt);

        expect(result.actions).toEqual([]);
    });

    it('refuses a track whose name a member only contains', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn the Drums and the Bass DI down 3 dB'
        );

        expect(result.actions).toEqual([]);
    });

    it('refuses a member whose whole reference names another object and only contains a track name', () => {
        // "Bass DI" is one reference, the VCA group's name, and no track carries it, so nothing
        // longer takes the contained "Bass" away from the track resolver's exact-name evidence.
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn the Drums and the Bass DI down 3 dB',
            {
                ...projectContext,
                tracks: [drums, bass, keys],
                vcaGroups: [{ id: 'vca-bass-di', name: 'Bass DI', gain: 1, muted: false, trackIds: [bass.id] }],
            }
        );

        expectNotGrounded(result, 2);
    });

    it('refuses a first member with an unresolved word before a known name', () => {
        const result = bridge(
            [gainCall(bass.id, { deltaDb: -3 }), gainCall(drums.id, { deltaDb: -3 })],
            'lower Acoustic Bass and Drums by 3 dB',
            { ...projectContext, tracks: [bass, drums] }
        );

        expect(result.actions).toEqual([]);
    });

    it('refuses the whole list when one member names two tracks', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            prompt,
            projectWithTwoBassTracks
        );

        expect(result.actions).toEqual([]);
    });

    it('refuses the whole list when one member names no track', () => {
        const unresolvedPrompt = 'turn the Drums and the Strings down 3 dB';

        const unknownWord = bridge([gainCall(drums.id, { deltaDb: -3 })], unresolvedPrompt);
        const withGuess = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(keys.id, { deltaDb: -3 })],
            unresolvedPrompt
        );
        const groupReference = bridge([gainCall(drums.id, { deltaDb: -3 })], unresolvedPrompt, projectWithStringsGroup);

        expect(unknownWord.actions).toEqual([]);
        expect(withGuess.actions).toEqual([]);
        expect(groupReference.actions).toEqual([]);
    });

    it('refuses a list that reaches the master fader through a track call', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(master.id, { deltaDb: -3 })],
            'turn the Drums and the Master down 3 dB'
        );

        expect(result.actions).toEqual([]);
    });

    it('refuses track fader calls for a list whose change names a send', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn the Drums and the Bass send down 3 dB'
        );

        expect(result.actions).toEqual([]);
    });
});

function expectNotGrounded(result: ReturnType<typeof bridge>, callCount: number) {
    expect(result.actions).toEqual([]);
    expect(result.rejections).toMatchObject(
        Array.from({ length: callCount }, (_, index) => ({ index, name: 'setTrackGain', reason: NOT_GROUNDED }))
    );
}

describe('a coordinated level list refuses itself when another clause names a member', () => {
    it.each([
        'turn the Drums and the Bass down 3 dB but not the Bass',
        'turn the Drums and the Bass down 3 dB but leave the Bass alone',
        'turn the Drums and the Bass down 3 dB but leave the Bass pan alone',
        'turn the Drums and the Bass down 3 dB and mute the Bass later',
        'turn the Drums and the Bass down 3 dB and keep the Bass',
        'turn the Drums and the Bass down 3 dB, but leave the Bass gain unchanged',
        'turn the Drums and the Bass down 3 dB, but do not mute Bass',
        'turn the Drums and the Bass down 3 dB; solo everything with the exception of Bass',
        'turn Drums and Bass down 3 dB; do not change Drums gain and Bass pan',
        'turn Drums and Bass down 3 dB; do not change the pan and solo and fader of "Bass"',
        'turn Drums and Bass down 3 dB; leave track-bass pan and fader unchanged',
        'turn Drums and Bass down 3 dB; do not change Vocals gain after adjusting Bass pan',
        'turn Drums and Bass down 3 dB; do not mute Bass once gain is adjusted',
        'turn Drums and Bass down 3 dB; do not change Bass pan and Strings fader',
        'set Drums and Bass volume to -6 dB; leave Bass pan and solo and fader unchanged',
    ])('refuses every call for the list in "%s"', (prompt) => {
        const value: Record<string, number> = prompt.startsWith('set ') ? { gainDb: -6 } : { deltaDb: -3 };

        expectNotGrounded(bridge([gainCall(drums.id, value), gainCall(bass.id, value)], prompt), 2);
        expectNotGrounded(bridge([gainCall(drums.id, value)], prompt), 1);
        expectNotGrounded(bridge([gainCall(bass.id, value)], prompt), 1);
    });

    it.each([
        'turn the Drums and the Bass down 3 dB but not the Bass',
        'turn Drums and Bass down 3 dB; leave Bass pan and fader alone',
        'turn Drums and Bass down 3 dB; do not change Vocals gain after adjusting Bass pan',
    ])('refuses the list through the compiled and atomic routes in "%s"', (prompt) => {
        for (const compiled of [
            bridgeCompiledGainList(prompt, [drums, bass]),
            bridgeCompiledGainList(prompt, [drums]),
        ]) {
            expect(compiled.actions).toEqual([]);
            expect(compiled.rejections).not.toEqual([]);
        }
        expect(groundGainList(prompt, [drums, bass]).status).toBe('rejected');
        expect(groundGainList(prompt, [drums]).status).toBe('rejected');
        expect(groundGainList(prompt, [drums, bass], projectContext, true).status).toBe('rejected');
        expect(groundGainList(prompt, [drums], projectContext, true).status).toBe('rejected');
    });

    it('refuses the list when another clause names a member as the selected track', () => {
        const prompt = 'turn the Drums and the Bass down 3 dB but leave this track alone';
        const bassSelected = { ...projectContext, selectedTrackId: bass.id };

        expectNotGrounded(
            bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt, bassSelected),
            2
        );
        expectNotGrounded(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, bassSelected), 1);
    });

    it.each([
        'except Bass',
        'excluding Bass',
        'besides Bass',
        'minus Bass',
        'other than Bass',
        'rather than Bass',
        'apart from Bass',
        'save for Bass',
        'with exception of Bass',
        'with the exception of Bass',
        'all but Bass',
        'not including Bass',
        'keep Bass unchanged',
        'preserve Bass',
        'retain Bass',
    ])('refuses the whole list when the restriction phrase "%s" names a member', (restriction) => {
        const prompt = `turn the Drums and the Bass down 3 dB, ${restriction}`;

        expectNotGrounded(bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt), 2);
        expectNotGrounded(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt), 1);
    });
});

describe('a coordinated level list refuses itself when a member is singled out without a name', () => {
    it.each([
        'turn the Drums and the Bass down 3 dB but not the second one',
        'turn the Drums and the Bass down 3 dB but not the latter',
        'turn the Drums and the Bass down 3 dB except the last one',
        'turn the Drums and the Bass down 3 dB, excluding the second',
        'turn the Drums and the Bass down 3 dB and leave the other alone',
        'turn the Drums and the Bass down 3 dB but leave one of them alone',
        'turn the Drums and the Bass down 3 dB and 6 dB respectively',
        'turn the Drums and the Bass down 3 dB and 6 dB',
        'turn the Drums and the Bass down 3 dB, 6 dB',
        'turn the Drums and the Bass down 3 dB, the latter by 6',
        'turn the Drums and the Bass down 3 dB (6 dB for the second)',
        'turn the Drums and the Bass down 3 dB, and 6 dB for the second',
        'turn Drums and Bass down 3 dB, then up 1 dB',
    ])('refuses every call for the list in "%s"', (prompt) => {
        expectNotGrounded(bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt), 2);
    });

    it.each([
        'turn the Drums and the Bass down 3 dB and pan the Keys left',
        'turn the Drums and the Bass down 3 dB and leave the Keys alone',
    ])('grounds the list when the other clause names a track outside it in "%s"', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it('refuses a member singled out without a name through a compiled command list', () => {
        const compiled = bridgeCompiledGainList('turn the Drums and the Bass down 3 dB but not the second one', [
            drums,
            bass,
        ]);

        expect(compiled.actions).toEqual([]);
        expect(compiled.rejections).not.toEqual([]);
    });

    it('grounds a compiled list when the other clause names a track outside it', () => {
        const compiled = bridgeCompiledGainList('turn the Drums and the Bass down 3 dB and pan the Keys left', [
            drums,
            bass,
        ]);

        expect(compiled.rejections).toEqual([]);
        expect(compiled.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });
});

describe('a coordinated level list keeps the protections of tracks outside it', () => {
    it.each([
        'turn Drums and Bass down 3 dB; do not change pan, solo, and fader of Strings',
        'turn Drums and Bass down 3 dB; leave Bass DI pan and fader unchanged',
    ])('refuses the list when a clause of a restriction names no track in "%s"', (prompt) => {
        // "solo" and "fader unchanged" are clauses of their own that name no track outside the
        // list, so they could be singling out a member; the list grounds nothing.
        expectNotGrounded(bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt), 2);
    });

    it('does not protect Bass from gain when the separate restriction names Bass DI', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn Drums and Bass down 3 dB; leave Bass DI pan unchanged'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it.each([
        ['turn Drums and Bass down 3 dB; leave Vocals fader unchanged after adjusting Keys pan', projectContext],
        [
            'turn the Drums and the Bass down 3 dB but leave this track alone',
            { ...projectContext, selectedTrackId: keys.id },
        ],
    ])('grounds both listed tracks when another clause names only a track outside it in "%s"', (prompt, context) => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            prompt,
            context
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it('grounds the list beside a change for a track another clause names', () => {
        const result = bridge(
            [
                gainCall(drums.id, { deltaDb: -3 }),
                gainCall(bass.id, { deltaDb: -3 }),
                { name: 'setTrackPan', arguments: { trackId: keys.id, pan: -50 } },
            ],
            'turn the Drums and the Bass down 3 dB and pan the Keys left'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            gainAction(drums.id, { deltaDb: -3 }),
            gainAction(bass.id, { deltaDb: -3 }),
            { type: 'setTrackPan', payload: { trackId: keys.id, pan: -50 } },
        ]);
    });

    it('keeps quoted restriction vocabulary inert', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn the Drums and the Bass down 3 dB and rename Vocals to "with the exception of Bass"'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it('refuses a protected track the list does not name', () => {
        const result = bridge(
            [
                gainCall(drums.id, { deltaDb: -3 }),
                gainCall(bass.id, { deltaDb: -3 }),
                gainCall(drumBus.id, { deltaDb: -3 }),
            ],
            'turn the Drums and the Bass down 3 dB and leave the Drum Bus alone'
        );

        expect(result.actions).not.toContainEqual(gainAction(drumBus.id, { deltaDb: -3 }));
    });

    it('grounds the list when the protection names a track outside it', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn the Drums and the Bass down 3 dB and leave the Drum Bus alone'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });
});

/**
 * An explicit protection is only as good as the references it binds. One holding a concrete reference
 * in a singular object form that binds to nothing (an owner qualified by a control or object kind,
 * a position, or an unavailable selection phrase) cannot be enforced, so the request grounds nothing:
 * an incomplete protection is a rejection, never an empty permission set, for one target, a coordinated
 * list and every route alike. Anything else a protection holds is no target and never refuses: a quality, the rest of the
 * mix, a project setting, filler, a kind noun beside a name, or the selected clip.
 */
describe('an explicit protection naming a reference that binds to nothing refuses the request', () => {
    const unresolvedProtections: Array<[string, string, ProjectContext]> = [
        ['do not change pan, solo, and fader of Strings', 'Strings', projectContext],
        ['leave Keys as well as the first track alone', 'first track', projectContext],
        ['leave Keys along with the second track alone', 'second track', projectContext],
        ['leave Keys as well as the last one alone', 'last one', projectContext],
        ['leave the Keys alone except the second one', 'second one', projectContext],
        ["leave Ghost's fader alone", 'Ghost', projectContext],
        ['leave Ghost’s fader alone', 'Ghost', projectContext],
        ['keep the Ghost track as is', 'Ghost', projectContext],
        ['the pan of Ghost stays as is', 'Ghost', projectContext],
        ['leave Ghost and keep the Kick track alone', 'Kick', projectContext],
        ['without touching the Ghost send', 'Ghost', projectContext],
        ['leave track 3 alone', 'track 3', projectContext],
    ];

    function expectRefusedNamingReference(result: ReturnType<typeof bridge>, reference: string) {
        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: '<batch>', reason: expect.stringContaining(`"${reference}"`) },
        ]);
    }

    it.each(unresolvedProtections)(
        'refuses one target when the protection "%s" cannot bind %s',
        (protection, reference, context) => {
            const prompt = `turn the Drums down 3 dB; ${protection}`;

            expectRefusedNamingReference(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, context), reference);
        }
    );

    it.each(unresolvedProtections.map(([protection, , context]) => ({ protection, context })))(
        'refuses a coordinated list when the protection "$protection" cannot bind',
        ({ protection, context }) => {
            const prompt = `turn the Drums and the Bass down 3 dB and ${protection}`;
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
                prompt,
                context
            );

            // A list already refuses a clause naming a track beside it, so the reason may be either.
            expect(result.actions).toEqual([]);
            expect(result.rejections).not.toEqual([]);
        }
    );

    it.each([
        ['turn the Drums down 3 dB and leave Keys as well as the first track alone', [drums]],
        ['turn the Drums and the Bass down 3 dB and leave Keys plus it alone', [drums, bass]],
    ])('refuses the compiled and atomic routes in "%s"', (prompt, tracks) => {
        const compiled = bridgeCompiledGainList(prompt, tracks);

        expect(compiled.actions).toEqual([]);
        expect(compiled.rejections).not.toEqual([]);
        expect(groundGainList(prompt, tracks).status).toBe('rejected');
        expect(groundGainList(prompt, tracks, projectContext, true).status).toBe('rejected');
    });

    it('names every unbound reference of the request', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 })],
            'turn the Drums down 3 dB and leave the Ghost track alone; do not change the fader of the second one'
        );

        expect(result.rejections).toEqual([
            { index: 0, name: '<batch>', reason: expect.stringMatching(/"Ghost", "second one"/u) },
        ]);
    });

    it.each([
        'turn the Drums down 3 dB and leave Keys as well as the Vocals alone',
        'turn the Drums down 3 dB and leave Keys, Vocals and the Drum Bus alone',
        'turn the Drums down 3 dB; do not change pan, solo, and fader of Keys',
        'turn the Drums down 3 dB and leave "Bass DI" and Keys unchanged',
        'turn the Drums down 3 dB; with Keys unchanged',
        'turn the Drums down 3 dB and Keys stays as is',
        'turn the Drums down 3 dB, no changes to Keys',
        'turn the Drums down 3 dB; without touching Keys',
        'turn the Drums down 3 dB and leave Keys untouched',
        'turn the Drums down 3 dB and leave Keys be',
        'turn the Drums down 3 dB; Keys should not change',
        'turn the Drums down 3 dB but not the Keys',
        'turn the Drums down 3 dB and leave Keys and keep Vocals alone',
    ])('still grounds the asked change when every protected reference binds in "%s"', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    it.each([
        // qualities and aesthetics
        'keep it warm',
        'keep the groove intact',
        "don't change the vibe",
        'leave the Tone alone',
        // the rest of the mix
        'keep the rest alone',
        'leave anything else alone',
        'leave the rest of the song alone',
        'keep everything else unchanged except the Keys',
        // project settings
        'keep the tempo as is',
        'keep the BPM the same',
        // filler and kind nouns around a bound name
        'leave my Keys alone',
        'leave the Keys track and the Vocals channel alone',
        'keep the Keys at the same level',
        'leave the Drum Bus alone',
        // notes, markers and the selected clip
        "don't edit the Keys MIDI",
        'keep the selected clip as is',
        // the keep, leave and alone words outside any protection
        'keep going',
        'keep it simple',
        'leave it at that',
        'leave room for the Keys',
        'rename Vocals to "leave Ghost alone"',
    ])('does not refuse the asked change over "%s", which names no target', (extra) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], `turn the Drums down 3 dB; ${extra}`);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    it.each([
        'keep the drum pattern as is',
        'leave the drum fills alone',
        'keep the vocal chain intact',
        'leave the Drum Buss alone',
        'keep the Attack as is',
        "don't touch the Tuning",
        'Swing stays the same.',
        'Inputs unchanged',
        'leave the Audio tracks alone',
        'leave the Backing tracks alone',
        'leave the Kick alone',
        'Ghost stays as is',
        'keep Spotify loudness in mind',
        'Leave The Keys Alone',
        'leave Ghost alone',
        'leave Keys and Ghost alone',
        'leave Ghost be',
        'without touching Ghost',
        'with Ghost unchanged',
        'Piano and Ghost stay as they are',
        'leave the Vocal alone',
        'keep "Ghost" as is',
        "don't touch the drum group",
        'leave the vocal bus alone',
    ])('grounds the asked change over a bare word or a category in "%s"', (protection) => {
        for (const prompt of [`turn the Drums down 3 dB; ${protection}`, `Turn the Drums down 3 dB. ${protection}`]) {
            const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        }
    });

    it.each([
        'turn the Drums down 3 dB and leave Rock and Roll alone',
        'turn the Drums down 3 dB and leave "Rock and Roll" unchanged',
        'turn the Drums down 3 dB, leave Keys and Rock and Roll alone',
    ])('binds a name that holds a stop word whole in "%s"', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, projectWithQuotedOverlap);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    it.each([
        ['turn the Drums down 3 dB and leave Keys as well as the Vocals alone', vocals],
        ['turn the Drums down 3 dB and leave Keys along with the Bass alone', bass],
        ['turn the Drums down 3 dB; do not change pan, solo, and fader of Keys', keys],
    ])('still refuses an extra call on a track the bound protection names in "%s"', (prompt, protectedTrack) => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(protectedTrack.id, { deltaDb: -3 })],
            prompt
        );

        expect(result.actions).not.toContainEqual(gainAction(protectedTrack.id, { deltaDb: -3 }));
    });

    it('binds a selection phrase through the selected track, and protects that track', () => {
        const prompt = 'turn the Drums down 3 dB and leave this track alone';
        const bassSelected = { ...projectContext, selectedTrackId: bass.id };
        const drumsSelected = { ...projectContext, selectedTrackId: drums.id };

        const protectsOther = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, bassSelected);
        expect(protectsOther.rejections).toEqual([]);
        expect(protectsOther.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        expect(bridge([gainCall(bass.id, { deltaDb: -3 })], prompt, bassSelected).actions).toEqual([]);
        expect(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, drumsSelected).actions).toEqual([]);
    });

    it.each(['leave this track alone', 'leave the selected track alone'])(
        'refuses a selection phrase when nothing is selected in "%s"',
        (protection) => {
            const result = bridge([gainCall(drums.id, { deltaDb: -3 })], `turn the Drums down 3 dB; ${protection}`);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('resolves to no') },
            ]);
        }
    );

    it('protects only the control a protection names on the selected track', () => {
        const drumsSelected = { ...projectContext, selectedTrackId: drums.id };
        const prompt = 'turn the Drums down 3 dB; keep its pan as is';
        const faderProtected = 'turn the Drums down 3 dB; keep its fader as is';

        const gainChange = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, drumsSelected);
        expect(gainChange.rejections).toEqual([]);
        expect(gainChange.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        expect(bridge([gainCall(drums.id, { deltaDb: -3 })], faderProtected, drumsSelected).actions).toEqual([]);
    });

    it('protects the member tracks of a VCA group a protection names, and only those', () => {
        const prompt = (track: string) => `turn ${track} down 3 dB; do not change pan, solo, and fader of Strings`;

        const member = bridge([gainCall(keys.id, { deltaDb: -3 })], prompt('Keys'), projectWithStringsGroup);
        expect(member.actions).toEqual([]);
        expect(member.rejections).toEqual([{ index: 0, name: '<batch>', reason: expect.stringContaining('"Keys"') }]);

        const outsider = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt('Drums'), projectWithStringsGroup);
        expect(outsider.rejections).toEqual([]);
        expect(outsider.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    it('refuses a subject after a colon whose protection names no object', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 })],
            'turn the Drums down 3 dB: Ghost should not change'
        );

        expect(result.actions).toEqual([]);
    });

    it('does not refuse an unrelated name beside a change to another track', () => {
        const result = bridge(
            [gainCall(vocals.id, { deltaDb: -2 })],
            'lower the Vocals by 2 dB and Sarah likes the Keys as is'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -2 })]);
    });

    it.each([
        'turn the Drums down 3 dB; keep Spotify loudness in mind',
        'turn the Drums down 3 dB; and keep Mike happy',
        "turn the Drums down 3 dB; don't change the Keys until Friday",
        "turn the Drums down 3 dB; don't touch the Keys, Sam is still editing them",
        'turn the Drums down 3 dB and Sarah likes the Keys as is',
        'turn the Drums down 3 dB; Leave The Keys Alone',
        'turn the Drums down 3 dB; Keep Everything Else The Same',
        'turn the Drums down 3 dB; keep the Low End intact',
        'turn the Drums down 3 dB; keep the Abbey Road vibe intact',
        'turn the Drums down 3 dB; keep the Bass Mono as is',
        'turn the Drums down 3 dB; keep the "warm" sound as is',
        "turn the Drums down 3 dB; don't change the 'vibe'",
        'turn the Drums down 3 dB; keep "Ghost" as is',
        'turn the Drums down 3 dB; Drums stays punchy',
    ])('does not refuse the asked change over a name that is no object in "%s"', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    describe('"it" and "its" point at the request\'s one named target', () => {
        it.each([
            'turn the Drums down 3 dB but keep its pan as is',
            'turn the Drums down 3 dB, then leave it alone',
            "turn the Drums down 3 dB and don't touch it",
        ])('grounds the asked change with nothing selected in "%s"', (prompt) => {
            const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        });

        it('keeps the pan of that target, so a pan change in the batch refuses', () => {
            const pan = { name: 'setTrackPan', arguments: { trackId: drums.id, pan: -20 } };
            const unprotected = bridge(
                [gainCall(drums.id, { deltaDb: -3 }), pan],
                'turn the Drums down 3 dB and pan the Drums 20% left'
            );
            expect(unprotected.rejections).toEqual([]);

            const protectedPan = bridge(
                [gainCall(drums.id, { deltaDb: -3 }), pan],
                'turn the Drums down 3 dB and pan the Drums 20% left but keep its pan as is'
            );
            expect(protectedPan.actions).toEqual([]);
            expect(protectedPan.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Drums"') },
            ]);
        });

        it('leaves the pronoun to the selection only when the request names no target', () => {
            const selected = { ...projectContext, selectedTrackId: bass.id };
            const named = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'turn the Drums down 3 dB; keep its fader as is',
                selected
            );
            expect(named.actions).toEqual([]);
            expect(named.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Drums"') },
            ]);
        });
    });

    describe('forms that protect the selected track', () => {
        const drumsSelected = { ...projectContext, selectedTrackId: drums.id };

        it.each([
            "turn the Drums down 3 dB; leave the selected track's fader alone",
            'turn the Drums down 3 dB; leave the selected track’s fader alone',
            "turn the Drums down 3 dB; keep this track's volume as is",
            'turn the Drums down 3 dB; keep the selected track settings as is',
            'turn the Drums down 3 dB; leave the selected track sends and fader alone',
            'turn the Drums down 3 dB with the selected track unchanged',
            'turn the Drums down 3 dB except the selected track',
        ])('refuses a change to the selected track in "%s"', (prompt) => {
            const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, drumsSelected);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Drums"') },
            ]);
        });

        it.each([
            "turn the Drums down 3 dB; leave the selected track's fader alone",
            'turn the Drums down 3 dB; keep the selected track settings as is',
            'turn the Drums down 3 dB with the selected track unchanged',
            'turn the Drums down 3 dB except the selected track',
        ])('refuses the form as unbound with nothing selected in "%s"', (prompt) => {
            expect(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt).actions).toEqual([]);
        });

        it('keeps a selected track a send protection names, not its fader', () => {
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'turn the Drums down 3 dB; leave the selected track sends alone',
                drumsSelected
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        });

        it('reads an "along with" list that names the selected track', () => {
            const keysSelected = { ...projectContext, selectedTrackId: keys.id };
            const result = bridge(
                [gainCall(keys.id, { deltaDb: -3 })],
                'turn the Keys down 3 dB and leave Drums along with this track alone',
                keysSelected
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Keys"') },
            ]);
        });

        it('lets a carve-out exempt the selected track from the protection it follows', () => {
            const keysSelected = { ...projectContext, selectedTrackId: keys.id };
            const result = bridge(
                [gainCall(keys.id, { deltaDb: -3 })],
                'turn the Keys down 3 dB and leave Bass alone except this track',
                keysSelected
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(keys.id, { deltaDb: -3 })]);
        });
    });

    describe('only an object form of an unbound name refuses', () => {
        it.each([
            'turn the Drums down 3 dB; Leave Ghost alone',
            'turn the Drums down 3 dB and leave the Kick alone',
            'turn the Drums down 3 dB except for the Intro',
            'turn the Drums down 3 dB but not in the Bridge',
            'turn the Drums down 3 dB. Ghost stays as is.',
            'Ghost stays as is, turn the Drums down 3 dB',
            'turn the Drums down 3 dB; Piano and Ghost stay as they are',
            'Turn the Drums down 3 dB. Levels unchanged.',
            'Turn the Drums down 3 dB. Rest as is.',
            'Turn the Drums down 3 dB. Others unchanged.',
            'Turn the Drums down 3 dB. Automation stays as is.',
            'turn the Drums down 3 dB; leave the Levels alone',
            'turn the Drums down 3 dB; keep the Fx as is',
            'turn the Drums down 3 dB; keep the Low End as is',
            "turn the Drums down 3 dB; don't touch the Equalizer",
            'turn the Drums down 3 dB; keep the Meter as is',
            'turn the Drums down 3 dB; do not change the Time Signature',
            'turn the Drums down 3 dB and Keep Everything Else The Same',
        ])('grounds the asked change in "%s"', (prompt) => {
            const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        });

        it.each([
            ['turn the Drums down 3 dB; do not change pan, solo, and fader of Strings', 'Strings'],
            ["turn the Drums down 3 dB; leave Ghost's fader alone", 'Ghost'],
            ['turn the Drums down 3 dB; keep the Ghost track as is', 'Ghost'],
            ['turn the Drums down 3 dB; keep the "Ghost" track as is', 'Ghost'],
            ['turn the Drums down 3 dB; the pan of Ghost stays as is', 'Ghost'],
            ['turn the Drums down 3 dB; Leave the Ghost track alone', 'Ghost'],
            ['turn the Drums down 3 dB except the Ghost track', 'Ghost'],
            ['turn the Drums down 3 dB. The Ghost track stays as is.', 'Ghost'],
        ])('still refuses the unbound object in "%s"', (prompt, reference) => {
            expectRefusedNamingReference(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt), reference);
        });
    });

    describe("the master output is the project's own", () => {
        it.each(["don't change the master bus", 'leave the master channel alone'])(
            'grounds the asked change over "%s" with no Master track',
            (protection) => {
                const noMaster = {
                    ...projectContext,
                    tracks: projectContext.tracks.filter(({ id }) => id !== 'master'),
                };
                const result = bridge(
                    [gainCall(drums.id, { deltaDb: -3 })],
                    `turn the Drums down 3 dB; ${protection}`,
                    noMaster
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
            }
        );
    });

    describe('a control or kind of a description grounds, of a written name refuses', () => {
        it.each([
            'keep the level of the mix the same',
            "don't change the volume of the song",
            'keep the gain of each track the same',
            'keep the level of detail as is',
            "keep the song's level as is",
            "keep everyone's levels the same",
            "keep the singer's pan as is",
            'keep the fader of everything else as is',
            'leave the Mix bus alone',
            'keep the Stereo bus as is',
            'leave the FX return alone',
            'leave the Click track alone',
        ])('grounds the asked change over "%s"', (protection) => {
            for (const prompt of [
                `turn the Drums down 3 dB; ${protection}`,
                `${protection}, turn the Drums down 3 dB`,
            ]) {
                const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
            }
        });

        it('grounds a kind form of a name at a sentence start', () => {
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'Ghost track stays as is, turn the Drums down 3 dB'
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        });

        it('grounds the master output with no Master track', () => {
            const noMaster = { ...projectContext, tracks: projectContext.tracks.filter(({ id }) => id !== 'master') };
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'turn the Drums down 3 dB; leave the Master track alone',
                noMaster
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        });

        it.each([
            ['keep the fader of Ghost as is', 'Ghost'],
            ["leave Ghost's fader alone", 'Ghost'],
            ["leave Mike's fader alone", 'Mike'],
            ['leave the Kick VCA alone', 'Kick'],
            ['leave the Kick fader alone', 'Kick'],
            ['keep the Kick pan as is', 'Kick'],
            ['leave the pan on Kick alone', 'Kick'],
            ['leave the Ghost audio track alone', 'Ghost audio'],
        ])('still refuses "%s"', (protection, reference) => {
            expectRefusedNamingReference(
                bridge([gainCall(drums.id, { deltaDb: -3 })], `turn the Drums down 3 dB; ${protection}`),
                reference
            );
        });
    });

    describe('a kind form whose name is a variant of one project object protects it', () => {
        it.each(['leave the Vocal track alone', "don't touch the Vocal track"])(
            'refuses a change to Vocals in "%s"',
            (protection) => {
                const result = bridge(
                    [gainCall(vocals.id, { deltaDb: -3 })],
                    `turn the Vocals down 3 dB; ${protection}`
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([
                    { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Vocals"') },
                ]);
            }
        );

        it('grounds a change to another track', () => {
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'turn the Drums down 3 dB; leave the Vocal track alone'
            );

            expect(result.rejections).toEqual([]);
        });
    });

    describe("otherwise exempts the request's own targets", () => {
        it.each([
            ['turn the Drums down 3 dB; leave the Drums untouched otherwise', drums, -3],
            ['lower the Vocals by 2 dB and leave the Vocals alone otherwise', vocals, -2],
        ])('grounds the change in "%s"', (prompt, track, deltaDb) => {
            const result = bridge([gainCall(track.id, { deltaDb })], prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(track.id, { deltaDb })]);
        });
    });

    describe('a track named by its exact name', () => {
        it.each([
            'turn the Vocals down 3 dB; leave Vocals alone',
            'turn the Vocals down 3 dB; keep Vocals as is',
            'turn the Vocals down 3 dB; Vocals stays as is',
            'turn the Vocals down 3 dB and do not change Vocals',
            'turn the Vocals down 3 dB; leave the Vocals fader alone',
        ])('refuses a change to the track it keeps in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { deltaDb: -3 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Vocals"') },
            ]);
        });

        it('keeps only the controls a name beside a control names', () => {
            const pan = { name: 'setTrackPan', arguments: { trackId: vocals.id, pan: -20 } };
            const result = bridge([pan], 'pan the Vocals 20% left; leave the Vocals fader alone');

            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });
    });

    describe('a singular or plural variant of a name is a bare word', () => {
        it.each(['leave the Vocal alone', 'keep the drum pattern the same', 'leave the Drum alone'])(
            'grounds a change to the track it resembles in "%s"',
            (protection) => {
                const result = bridge(
                    [gainCall(vocals.id, { deltaDb: -3 })],
                    `turn the Vocals down 3 dB; ${protection}`
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 })]);
            }
        );
    });

    describe('intact exempts only a quality', () => {
        const bassSelected = { ...projectContext, selectedTrackId: bass.id };

        it('refuses the selected track kept intact on the bridge route', () => {
            const result = bridge(
                [gainCall(bass.id, { deltaDb: -3 })],
                'turn the Bass down 3 dB; keep the selected track intact',
                bassSelected
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Bass"') },
            ]);
        });

        it('refuses the selected track kept intact on the atomic route', () => {
            const prompt = 'turn the Bass down 3 dB; keep the selected track intact';

            expect(groundGainList(prompt, [bass], bassSelected).status).toBe('rejected');
            expect(groundGainList(prompt, [bass], bassSelected, true).status).toBe('rejected');
        });

        it.each(['keep Strings intact', 'Strings stays intact'])(
            'refuses a change to a group member in "%s" on the bridge and atomic routes',
            (protection) => {
                const prompt = `turn the Keys down 3 dB; ${protection}`;
                const result = bridge([gainCall(keys.id, { deltaDb: -3 })], prompt, projectWithStringsGroup);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([
                    { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Keys"') },
                ]);
                expect(groundGainList(prompt, [keys], projectWithStringsGroup).status).toBe('rejected');
                expect(groundGainList(prompt, [keys], projectWithStringsGroup, true).status).toBe('rejected');
            }
        );

        it('refuses an unbound selection phrase closed by intact', () => {
            expectRefusedNamingReference(
                bridge(
                    [gainCall(drums.id, { deltaDb: -3 })],
                    'turn the Drums down 3 dB; keep the selected track intact'
                ),
                'the selected track'
            );
        });

        it('grounds a quality closed by intact', () => {
            const prompt = 'turn the Drums down 3 dB; keep the Low End intact';
            const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
            expect(groundGainList(prompt, [drums]).status).toBe('grounded');
        });
    });

    describe('a held state closes a protection at the clause end (#7463)', () => {
        const kick = createTrack({ id: 'track-kick', name: 'Kick' });
        const tracks = [drums, bass, kick, master];
        const bassSelected: ProjectContext = { ...projectContext, tracks, selectedTrackId: bass.id };
        const drumsSelected: ProjectContext = { ...projectContext, tracks, selectedTrackId: drums.id };
        const nothingSelected: ProjectContext = { ...projectContext, tracks };
        const drumsSecond: ProjectContext = { ...projectContext, tracks: [bass, drums, kick, master] };

        const withVocals: ProjectContext = { ...projectContext, tracks: [drums, bass, kick, vocals, keys, master] };

        /** The reasons the compiled routes give for a protected target, never the target authority a cut meets first. */
        const PROTECTION_REASON =
            /protected or excluded|protected or unresolved target|a protection in it leaves alone/u;

        function compiledRouteReasons(prompt: string, target: ProjectTrack, context: ProjectContext): string[] {
            const atomic = groundGainList(prompt, [target], context, true);
            return [
                ...bridgeCompiledGainList(prompt, [target], context).rejections.map(({ reason }) => reason),
                atomic.status === 'rejected' ? atomic.rejectionReason : 'grounded',
            ];
        }

        /** What every route does with a cut of the target: the compiled routes' reasons, the direct status and the bridge. */
        function readRouteOutcomes(prompt: string, target: ProjectTrack, context: ProjectContext) {
            const reasons = compiledRouteReasons(prompt, target, context);
            const result = bridge([gainCall(target.id, { deltaDb: -3 })], prompt, context);
            return {
                compiledRouteCount: reasons.length,
                unprotectedReasons: reasons.filter((reason) => !PROTECTION_REASON.test(reason)),
                directStatus: groundGainList(prompt, [target], context).status,
                actions: result.actions,
                rejections: result.rejections,
            };
        }

        /** The request refuses on every route, and the compiled routes refuse for its protection. */
        function refusedOnEveryRoute(target: ProjectTrack) {
            return {
                compiledRouteCount: 2,
                unprotectedReasons: [],
                directStatus: 'rejected',
                actions: [],
                rejections: [
                    { index: 0, name: '<batch>', reason: expect.stringContaining(`Request changes "${target.name}"`) },
                ],
            };
        }

        it.each([
            ['turn the Drums down 3 dB and keep this track frozen', drums, drumsSelected],
            ['turn the Kick down 3 dB and keep the Kick fader locked', kick, bassSelected],
            ['turn the Drums down 3 dB and keep the Drums as it was', drums, bassSelected],
            ['turn the Drums down 3 dB and keep the Drums safe', drums, bassSelected],
            ['turn the Drums down 3 dB; the Drums stay locked', drums, bassSelected],
            ['turn the Drums down 3 dB; the Drums remain fixed', drums, bassSelected],
        ])('refuses the protected track on every route in "%s"', (prompt, target, context) => {
            expect(readRouteOutcomes(prompt, target, context)).toEqual(refusedOnEveryRoute(target));
        });

        it.each([
            'turn the Vocals down 3 dB (keep the Vocals locked)',
            'turn the Vocals down 3 dB [keep the Vocals locked]',
            'turn the Vocals down 3 dB and keep the Vocals locked...',
            'turn the Vocals down 3 dB and keep the Vocals locked\u2026',
        ])('refuses the cut when closing marks follow the held state in "%s"', (prompt) => {
            expect(readRouteOutcomes(prompt, vocals, withVocals)).toEqual(refusedOnEveryRoute(vocals));
        });

        it.each([
            'turn the Vocals down 3 dB and the Vocals stay locked and Keys stay locked',
            'turn the Vocals down 3 dB; the Vocals stays locked, the Keys stays locked',
        ])('refuses the cut when a stay clause precedes another in "%s"', (prompt) => {
            expect(readRouteOutcomes(prompt, vocals, withVocals)).toEqual(refusedOnEveryRoute(vocals));
        });

        it('refuses the cut of a last member that has a stay verb', () => {
            const prompt = 'turn the Bass down 3 dB and keep Drums locked and Bass stays locked';

            expect(readRouteOutcomes(prompt, bass, bassSelected)).toEqual(refusedOnEveryRoute(bass));
        });

        it('refuses the cut of a member a closed list reaches only through a later closer', () => {
            const prompt = 'turn the Bass down 3 dB and keep Drums unchanged and Bass locked';

            expect(readRouteOutcomes(prompt, bass, bassSelected)).toEqual(refusedOnEveryRoute(bass));
        });

        it('admits the Bass mute a list member states, beside a closed member before and after it', () => {
            const prompt = 'lower the Keys and keep Drums unchanged and mute Bass and Vocals unchanged';
            const result = bridge(
                [{ name: 'muteTrack', arguments: { trackId: bass.id, muted: true } }],
                prompt,
                bassSelected
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(['muteTrack']);
        });

        it('admits the Keys mute and refuses the Bass cut beside a held word and a comma-and action', () => {
            const prompt = 'lower the Drums and keep Bass locked, and mute Keys';
            const keysSelected = { ...projectContext, selectedTrackId: keys.id };
            const mute = bridge(
                [{ name: 'muteTrack', arguments: { trackId: keys.id, muted: true } }],
                prompt,
                keysSelected
            );

            expect(mute.rejections.map((rejection) => rejection.reason)).toEqual([]);
            expect(mute.actions.map((action) => action.type)).toEqual(['muteTrack']);

            const cut = bridge(
                [gainCall(bass.id, { deltaDb: -3 })],
                'turn the Bass down 3 dB and keep Bass locked, and mute Keys',
                bassSelected
            );

            expect(cut.actions).toEqual([]);
            expect(cut.rejections).toHaveLength(1);
            expect(cut.rejections[0]?.reason).toMatch(PROTECTION_REASON);
        });

        const UNREAD_HELD_REASON =
            /Could not tell which tracks the protections? .* keeps? unchanged, so the request is refused\. Name each track to leave alone, for example "keep <track name> unchanged"$/u;

        it.each([
            ['turn the Drums down 3 dB and keep Bass locked yet mute Keys', drums],
            ['turn the Drums down 3 dB and keep Bass locked while muting Keys', drums],
            ['turn the Drums down 3 dB and keep the drums locked to the grid and mute the bass', drums],
        ])('refuses on every route with the unread held clause reason in "%s"', (prompt, target) => {
            const outcome = readRouteOutcomes(prompt, target, bassSelected);

            expect(compiledRouteReasons(prompt, target, bassSelected)).toEqual([
                expect.stringMatching(UNREAD_HELD_REASON),
                expect.stringMatching(UNREAD_HELD_REASON),
            ]);
            expect(outcome.directStatus).toBe('rejected');
            expect(outcome.actions).toEqual([]);
            expect(outcome.rejections.map((rejection) => rejection.reason)).toEqual([
                expect.stringMatching(UNREAD_HELD_REASON),
            ]);
        });

        it.each([
            ['turn the Bass down 3 dB; keep the Overall Level locked', bass],
            ['turn the Bass down 3 dB; keep the Overall Level frozen', bass],
        ])('refuses on every route a held word closing a protection that names nothing in "%s"', (prompt, target) => {
            const outcome = readRouteOutcomes(prompt, target, bassSelected);

            expect(compiledRouteReasons(prompt, target, bassSelected)).toEqual([
                expect.stringMatching(UNREAD_HELD_REASON),
                expect.stringMatching(UNREAD_HELD_REASON),
            ]);
            expect(outcome.directStatus).toBe('rejected');
            expect(outcome.actions).toEqual([]);
            expect(outcome.rejections.map((rejection) => rejection.reason)).toEqual([
                expect.stringMatching(UNREAD_HELD_REASON),
            ]);
        });

        it('still grounds the same cut when the Overall Level is kept unchanged', () => {
            const prompt = 'turn the Bass down 3 dB; keep the Overall Level unchanged';
            const outcome = readRouteOutcomes(prompt, bass, bassSelected);

            expect(outcome.directStatus).toBe('grounded');
            expect(outcome.rejections).toEqual([]);
        });

        it('protects the Kick level kept locked exactly as one kept unchanged, and grounds the Bass cut', () => {
            const locked = 'turn the Bass down 3 dB; keep the Kick level locked';
            const unchanged = 'turn the Bass down 3 dB; keep the Kick level unchanged';

            expect(readRouteOutcomes(locked, bass, bassSelected)).toEqual(
                readRouteOutcomes(unchanged, bass, bassSelected)
            );
            expect(readRouteOutcomes(locked, bass, bassSelected)).toMatchObject({
                directStatus: 'grounded',
                actions: [gainAction(bass.id, { deltaDb: -3 })],
                rejections: [],
            });
            expect(readRouteOutcomes(locked, kick, bassSelected)).toEqual(
                readRouteOutcomes(unchanged, kick, bassSelected)
            );
            expect(readRouteOutcomes(locked, kick, bassSelected)).toMatchObject({
                directStatus: 'rejected',
                actions: [],
            });
        });

        it('refuses a Bass cut named between a held word and an action with the unread held clause reason', () => {
            const prompt = 'turn the Bass down 3 dB and keep Drums locked and Bass and mute Keys';
            const result = bridge([gainCall(bass.id, { deltaDb: -3 })], prompt, bassSelected);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(1);
            expect(result.rejections[0]?.reason).toMatch(UNREAD_HELD_REASON);
        });

        it('admits the Bass mute a line break after a held state leaves unprotected', () => {
            const prompt = 'keep Drums locked\nmute Bass';
            const result = bridge(
                [{ name: 'muteTrack', arguments: { trackId: bass.id, muted: true } }],
                prompt,
                bassSelected
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(['muteTrack']);
        });

        it('refuses the Drums cut beside the same list', () => {
            const prompt = 'turn the Drums down 3 dB and keep Drums unchanged and mute Bass and Vocals unchanged';

            expect(readRouteOutcomes(prompt, drums, bassSelected)).toEqual(refusedOnEveryRoute(drums));
        });

        it('refuses a position the resolver does not bind, as "alone" does, on every route', () => {
            const prompt = 'turn the Drums down 3 dB and keep the second track fixed';
            const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, drumsSecond);

            expectRefusedNamingReference(result, 'second track');
            expect(groundGainList(prompt, [drums], drumsSecond).status).toBe('rejected');
            expect(groundGainList(prompt, [drums], drumsSecond, true).status).toBe('rejected');
            expect(bridgeCompiledGainList(prompt, [drums], drumsSecond).actions).toEqual([]);
        });

        it('reads a bare "it" kept locked as it reads one kept unchanged', () => {
            const call = [gainCall(drums.id, { deltaDb: -3 })];
            const locked = bridge(call, 'turn the Drums down 3 dB and keep it locked', bassSelected);
            const unchanged = bridge(call, 'turn the Drums down 3 dB and keep it unchanged', bassSelected);

            expect(locked).toEqual(unchanged);
        });

        it.each([
            ['turn the Drums down 3 dB and keep the Drums locked and the Kick locked', drums],
            ['turn the Kick down 3 dB and keep the Drums locked, the Kick fixed', kick],
        ])('refuses a cut of a member listed before the last held state in "%s"', (prompt, target) => {
            expect(readRouteOutcomes(prompt, target, bassSelected)).toEqual(refusedOnEveryRoute(target));
        });

        it('protects the named Kick fader, not the Drums cut', () => {
            const prompt = 'turn the Drums down 3 dB and keep the Kick fader locked';
            const drumsOnly = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, bassSelected);
            expect(drumsOnly.rejections).toEqual([]);
            expect(drumsOnly.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);

            const withKick = bridge(
                [gainCall(drums.id, { deltaDb: -3 }), gainCall(kick.id, { deltaDb: -3 })],
                prompt,
                bassSelected
            );
            expect(withKick.actions).toEqual([]);
            expect(withKick.rejections).not.toEqual([]);
        });

        it('protects the selected Bass, not the Drums cut', () => {
            const prompt = 'turn the Drums down 3 dB and keep this track frozen';
            const drumsOnly = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, bassSelected);
            expect(drumsOnly.rejections).toEqual([]);
            expect(drumsOnly.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);

            const withBass = bridge(
                [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
                prompt,
                bassSelected
            );
            expect(withBass.actions).toEqual([]);
            expect(withBass.rejections).not.toEqual([]);
        });

        it('refuses an unbound selection phrase closed by a held state', () => {
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'turn the Drums down 3 dB; keep this track locked',
                nothingSelected
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('"this track"') },
            ]);
        });

        it.each([
            ['turn the Bass down 3 dB; keep the Drums locked to the grid', 'keep the Drums locked'],
            ['turn the Bass down 3 dB; keep the Bass fixed at -6 dB', 'keep the Bass fixed'],
        ])('refuses the held word it cannot read as a protection in "%s"', (prompt, clause) => {
            const result = bridge([gainCall(bass.id, { deltaDb: -3 })], prompt, bassSelected);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                {
                    index: 0,
                    name: '<batch>',
                    reason: `Could not tell which tracks the protection "${clause}" keeps unchanged, so the request is refused. Name each track to leave alone, for example "keep <track name> unchanged"`,
                },
            ]);
        });

        it('shows the placeholder, never the first project track, when that track is the one the request changes', () => {
            // Drums is the first project track and the request's own target: suggesting "keep Drums unchanged"
            // would block the requested cut.
            expect(projectContext.tracks[0]).toBe(drums);

            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'turn the Drums down 3 dB; keep Bass locked to the grid',
                bassSelected
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                {
                    index: 0,
                    name: '<batch>',
                    reason: 'Could not tell which tracks the protection "keep Bass locked" keeps unchanged, so the request is refused. Name each track to leave alone, for example "keep <track name> unchanged"',
                },
            ]);
        });

        it('refuses two unread held clauses in the plural, quoting both', () => {
            const result = bridge(
                [gainCall(bass.id, { deltaDb: -3 })],
                'turn the Bass down 3 dB; keep Drums locked to the grid; keep Keys locked to the grid',
                bassSelected
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                {
                    index: 0,
                    name: '<batch>',
                    reason: `Could not tell which tracks the protections "keep Drums locked", "keep Keys locked" keep unchanged, so the request is refused. Name each track to leave alone, for example "keep <track name> unchanged"`,
                },
            ]);
        });

        it.each([
            'turn the Bass down 3 dB; the Drums are frozen',
            'turn the Bass down 3 dB; put the Drums back as it was',
            'turn the Bass down 3 dB; the Bass is locked',
        ])('does not read a protection in "%s"', (prompt) => {
            const result = bridge([gainCall(bass.id, { deltaDb: -3 })], prompt, bassSelected);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(bass.id, { deltaDb: -3 })]);
        });
    });

    describe('a protection verb after a semicolon or colon is a request', () => {
        it.each(['turn the Keys down 3 dB; Leave Strings alone', 'turn the Keys down 3 dB: Keep Strings unchanged'])(
            'refuses a change to a group member in "%s"',
            (prompt) => {
                const result = bridge([gainCall(keys.id, { deltaDb: -3 })], prompt, projectWithStringsGroup);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([
                    { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Keys"') },
                ]);
            }
        );

        it('refuses a change to the selected track', () => {
            const bassSelected = { ...projectContext, selectedTrackId: bass.id };
            const result = bridge(
                [gainCall(bass.id, { deltaDb: -3 })],
                'turn the Bass down 3 dB; Leave the selected track alone',
                bassSelected
            );

            expect(result.actions).toEqual([]);
        });

        it('refuses an unbound object form after a semicolon', () => {
            expectRefusedNamingReference(
                bridge([gainCall(drums.id, { deltaDb: -3 })], 'turn the Drums down 3 dB; Leave the Ghost track alone'),
                'Ghost'
            );
        });
    });

    describe('rules the closed forms leave unpinned', () => {
        const keysSelected = { ...projectContext, selectedTrackId: keys.id };
        const bassSelected = { ...projectContext, selectedTrackId: bass.id };

        it('reads a selection phrase only in a closed form: "leave this track" with no closer grounds', () => {
            const result = bridge(
                [gainCall(keys.id, { deltaDb: -3 })],
                'turn the Keys down 3 dB and leave this track',
                keysSelected
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(keys.id, { deltaDb: -3 })]);
        });

        it('maps "faders" to the gain control, so a pan change on that track still grounds', () => {
            const pan = { name: 'setTrackPan', arguments: { trackId: bass.id, pan: -20 } };
            const prompt = (verb: string) => `${verb}; keep the selected track's faders as is`;

            const panned = bridge([pan], prompt('pan the Bass 20% left'), bassSelected);
            expect(panned.rejections).toEqual([]);
            expect(panned.actions).toHaveLength(1);

            const leveled = bridge(
                [gainCall(bass.id, { deltaDb: -3 })],
                prompt('turn the Bass down 3 dB'),
                bassSelected
            );
            expect(leveled.actions).toEqual([]);
            expect(leveled.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Bass"') },
            ]);
        });

        it('lets "except its pan" exempt a control, so a pan change on the target grounds', () => {
            const pan = { name: 'setTrackPan', arguments: { trackId: drums.id, pan: -20 } };
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 }), pan],
                'turn the Drums down 3 dB and pan the Drums 20% left and leave Bass alone except its pan'
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(2);
        });
    });

    describe('a VCA group an exclusion names', () => {
        const refusesMember = (result: ReturnType<typeof bridge>) => {
            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Keys"') },
            ]);
        };

        it.each(['turn the Keys down 3 dB except Strings', 'turn the Keys down 3 dB but not Strings'])(
            'refuses a change to a member track on the bridge route in "%s"',
            (prompt) => {
                refusesMember(bridge([gainCall(keys.id, { deltaDb: -3 })], prompt, projectWithStringsGroup));
            }
        );

        it.each(['turn the Keys down 3 dB except Strings', 'turn the Keys down 3 dB but not Strings'])(
            'refuses a change to a member track on the atomic route in "%s"',
            (prompt) => {
                expect(groundGainList(prompt, [keys], projectWithStringsGroup).status).toBe('rejected');
                expect(groundGainList(prompt, [keys], projectWithStringsGroup, true).status).toBe('rejected');
            }
        );

        it('grounds a change to a track outside the excluded group', () => {
            const result = bridge(
                [gainCall(drums.id, { deltaDb: -3 })],
                'turn the Drums down 3 dB except Strings',
                projectWithStringsGroup
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        });

        it('does not protect a group a carve-out exempts from a protection it follows', () => {
            const result = bridge(
                [gainCall(keys.id, { deltaDb: -3 })],
                'turn the Keys down 3 dB and leave Bass alone except Strings',
                projectWithStringsGroup
            );

            expect(result.rejections).toEqual([]);
        });
    });
});

describe('level requests outside a coordinated list ground as before', () => {
    it('grounds the two-clause form', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn Drums down 3 dB and Bass down 3 dB'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it('grounds a single named track', () => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], 'turn the Drums down 3 dB');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    it('still refuses a second call beside a single named track', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn the Drums down 3 dB'
        );

        expect(result.actions).not.toContainEqual(gainAction(bass.id, { deltaDb: -3 }));
    });
});

describe('a protection grounds what main grounds outside its object forms', () => {
    it('keeps a closed then-list protection on direct and atomic routes', () => {
        const allowed = 'turn Drums down 3 dB; leave Bass then Keys alone';
        const refused = 'turn Keys down 3 dB; leave Bass then Keys alone';

        expect(bridge([gainCall(drums.id, { deltaDb: -3 })], allowed).actions).toEqual([
            gainAction(drums.id, { deltaDb: -3 }),
        ]);
        expect(groundGainList(allowed, [drums]).status).toBe('grounded');
        expect(bridge([gainCall(keys.id, { deltaDb: -3 })], refused).actions).toEqual([]);
        expect(groundGainList(refused, [keys]).status).toBe('rejected');
    });

    it('keeps the known then-tail owner protected beside an unbound bare member', () => {
        const allowed = 'turn Drums down 3 dB; leave Ghost then Keys alone';
        const refused = 'turn Keys down 3 dB; leave Ghost then Keys alone';

        expect(bridge([gainCall(drums.id, { deltaDb: -3 })], allowed).actions).toEqual([
            gainAction(drums.id, { deltaDb: -3 }),
        ]);
        expect(bridge([gainCall(keys.id, { deltaDb: -3 })], refused)).toMatchObject({
            actions: [],
            rejections: [{ reason: expect.stringContaining('Request changes "Keys"') }],
        });
    });

    it.each([
        'turn the Drums down 3 dB and keep the Kick level punchy',
        'turn the Drums down 3 dB and keep an eye on the Kick level',
        'turn the Drums down 3 dB and keep the next one',
        'turn the Drums down 3 dB and leave the Kick fader where it is',
        'turn the Drums down 3 dB and leave the Drums alone except for the fader',
        'turn the Drums down 3 dB and keep the Drums unchanged other than the gain',
        'turn the Drums down 3 dB and keep the Gain Staging as is',
        "turn the Drums down 3 dB and don't change the Pan Law",
        'turn the Drums down 3 dB but leave the Drums clip alone',
        "turn the Drums down 3 dB but don't move the Drums plugin",
        'turn the Drums down 3 dB but otherwise leave the Drums alone',
        'turn the Drums down 3 dB, other than that leave the Drums alone',
        'turn the Drums down 3 dB and leave the Drums alone besides that',
        'turn the Drums down 3 dB; Overall level stays the same.',
        'TURN THE DRUMS DOWN 3 DB AND KEEP THE OVERALL LEVEL THE SAME',
    ])('grounds "%s" on the bridge and atomic routes', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
        expect(groundGainList(prompt, [drums]).status).toBe('grounded');
    });

    it.each([
        'turn the Drums down 3 dB and keep the Kick level punchy',
        'turn the Drums down 3 dB and keep an eye on the Kick level',
        'turn the Drums down 3 dB and keep the next one',
        'turn the Drums down 3 dB and leave the Kick fader where it is',
        'turn the Drums down 3 dB and keep the Gain Staging as is',
        "turn the Drums down 3 dB and don't change the Pan Law",
        'turn the Drums down 3 dB; Overall level stays the same.',
        'TURN THE DRUMS DOWN 3 DB AND KEEP THE OVERALL LEVEL THE SAME',
    ])('grounds the non-object wording "%s" on the compiled bridge and batch routes', (prompt) => {
        const bridged = bridgeCompiledGainList(prompt, [drums]);
        const batch = groundGainList(prompt, [drums], projectContext, true);

        expect({
            bridged: bridged.rejections,
            batch: batch.status === 'rejected' ? batch.rejectionReason : null,
        }).toEqual({
            bridged: [],
            batch: null,
        });
        expect(bridged.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    it.each([
        'turn the Drums down 3 dB and keep the Missing clip punchy',
        'turn the Drums down 3 dB and keep the Kick level punchy; keep the Missing clip unchanged',
        'turn the Drums down 3 dB and keep the Kick level punchy and leave the fader of "Ghost" alone',
        'turn the Drums down 3 dB excluding Alpha',
        'turn the Drums down 3 dB; keep unchanged',
        'turn the Drums down 3 dB and leave the fader alone',
        'turn the Drums down 3 dB and leave the Ghost track alone',
        'turn the Drums down 3 dB and keep the Kick level punchy then the snare crisp',
    ])('refuses "%s" on the compiled bridge and batch routes beside non-object wording', (prompt) => {
        expect(bridgeCompiledGainList(prompt, [drums]).actions).toEqual([]);
        expect(groundGainList(prompt, [drums], projectContext, true).status).toBe('rejected');
    });

    describe('a protection naming a project object that is no track keeps the compiled refusal', () => {
        const chorus = { id: 'device-chorus', name: 'Chorus', type: 'builtin-chorus', bypassed: false };
        const filterSweep = {
            id: 'lane-filter-sweep',
            trackId: bass.id,
            parameterId: 'cutoff',
            name: 'Filter Sweep',
            enabled: true,
            minValue: 0,
            maxValue: 1,
            points: [],
        };
        const context: ProjectContext = {
            ...projectContext,
            tracks: projectContext.tracks.map((track) =>
                track.id === bass.id ? { ...track, devices: [chorus] } : track
            ),
            sections: [{ id: 'section-outro-build', name: 'Outro Build', startBeat: 0, endBeat: 16 }],
            markers: [{ id: 'marker-drop-point', name: 'Drop Point', beat: 8 }],
            automationLanes: [filterSweep],
        };

        it.each(['the Chorus', 'the Outro Build', 'the Drop Point', 'the Filter Sweep'])(
            'refuses "leave %s alone" beside a Drums cut on the compiled bridge and batch routes',
            (object) => {
                const prompt = `turn the Drums down 3 dB and leave ${object} alone`;

                expect(bridgeCompiledGainList(prompt, [drums], context).actions).toEqual([]);
                expect(groundGainList(prompt, [drums], context, true).status).toBe('rejected');
            }
        );

        it('still grounds quality wording beside those objects on the compiled routes', () => {
            const prompt = 'turn the Drums down 3 dB and keep the Kick level punchy';

            expect(bridgeCompiledGainList(prompt, [drums], context).actions).toEqual([
                gainAction(drums.id, { deltaDb: -3 }),
            ]);
            expect(groundGainList(prompt, [drums], context, true).status).toBe('grounded');
        });
    });

    it('refuses a protection whose name is a track and a clip at once on the compiled bridge and batch routes', () => {
        const bassClip = {
            id: 'clip-bass',
            name: 'Bass',
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 8,
            noteCount: 0,
            locked: false,
        };
        const context: ProjectContext = {
            ...projectContext,
            tracks: projectContext.tracks.map((track) =>
                track.id === drums.id ? { ...track, clips: [bassClip], clipCount: 1 } : track
            ),
        };
        const prompt = 'turn the Drums down 3 dB and keep Bass punchy';

        expect(bridgeCompiledGainList(prompt, [drums], context).actions).toEqual([]);
        expect(groundGainList(prompt, [drums], context, true).status).toBe('rejected');
    });

    it('refuses a protection naming an empty VCA group on the compiled bridge and batch routes', () => {
        const context: ProjectContext = {
            ...projectContext,
            vcaGroups: [{ id: 'vca-brass', name: 'Brass', gain: 1, muted: false, trackIds: [] }],
        };
        const prompt = 'turn the Drums down 3 dB and keep the Brass punchy';

        expect(bridgeCompiledGainList(prompt, [drums], context).actions).toEqual([]);
        expect(groundGainList(prompt, [drums], context, true).status).toBe('rejected');
    });

    describe('a protection pointing at a selected clip keeps the compiled refusal', () => {
        const loop = {
            id: 'clip-loop-a',
            name: 'Loop A',
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 8,
            noteCount: 0,
            locked: false,
        };
        const context: ProjectContext = {
            ...projectContext,
            tracks: projectContext.tracks.map((track) =>
                track.id === bass.id ? { ...track, clips: [loop], clipCount: 1 } : track
            ),
            selectedClipId: loop.id,
            selectedClipIds: [loop.id],
        };

        it.each(['turn the Drums down 3 dB and leave this alone', 'turn the Drums down 3 dB and keep it unchanged'])(
            'refuses "%s" on the compiled bridge and batch routes',
            (prompt) => {
                expect(bridgeCompiledGainList(prompt, [drums], context).actions).toEqual([]);
                expect(groundGainList(prompt, [drums], context, true).status).toBe('rejected');
            }
        );
    });

    describe('an inert clause beside a clip protection grounds on the compiled routes', () => {
        const loop = {
            id: 'clip-loop-a',
            name: 'Loop A',
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 8,
            noteCount: 0,
            locked: false,
        };
        const context: ProjectContext = {
            ...projectContext,
            tracks: projectContext.tracks.map((track) =>
                track.id === bass.id ? { ...track, clips: [loop], clipCount: 1 } : track
            ),
        };

        it.each([
            'turn the Drums down 3 dB and keep it "Warm"; keep Loop A unchanged',
            // A quoted name holding the clip noun is no clip noun.
            'turn the Drums down 3 dB and keep "Clip Art" punchy; keep Loop A unchanged',
            // The clip noun another clause states leaves this one inert.
            'turn the Drums down 3 dB and keep the Kick level punchy; leave the Loop A clip alone',
            // The clip an earlier clause protects stays out of the quality clause after it.
            'turn the Drums down 3 dB; keep Loop A unchanged; keep the Kick level punchy',
        ])('grounds "%s" on the compiled bridge and batch routes', (prompt) => {
            expect(bridgeCompiledGainList(prompt, [drums], context)).toMatchObject({
                actions: [gainAction(drums.id, { deltaDb: -3 })],
                rejections: [],
            });
            expect(groundGainList(prompt, [drums], context, true).status).toBe('grounded');
        });
    });

    describe('a protection naming a clip by its name in lowercase keeps the compiled refusal', () => {
        const leadPart = {
            id: 'clip-lead-part',
            name: 'Lead Part',
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 8,
            noteCount: 0,
            locked: false,
        };
        const context: ProjectContext = {
            ...projectContext,
            tracks: projectContext.tracks.map((track) =>
                track.id === drums.id ? { ...track, clips: [leadPart], clipCount: 1 } : track
            ),
        };

        it.each([
            'turn the Drums down 3 dB and keep the lead part punchy',
            'turn the Drums down 3 dB; keep the Kick level punchy; keep the lead part punchy',
        ])('refuses "%s" on the compiled bridge and batch routes', (prompt) => {
            expect(bridgeCompiledGainList(prompt, [drums], context).actions).toEqual([]);
            expect(groundGainList(prompt, [drums], context, true).status).toBe('rejected');
        });
    });

    it('still refuses a carved-out track whose other controls the request changes', () => {
        const pan = { name: 'setTrackPan', arguments: { trackId: drums.id, pan: -20 } };
        const result = bridge([pan], 'pan the Drums 20% left; leave the Drums alone except for the fader');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: '<batch>', reason: expect.stringContaining('"Drums"') }]);
    });

    it.each(['do not change the pan, solo, and fader of Vocals', 'leave the fader and the pan of Vocals alone'])(
        'refuses a pan change to Vocals beside "%s"',
        (protection) => {
            const pan = { name: 'setTrackPan', arguments: { trackId: vocals.id, pan: -20 } };
            const result = bridge([pan], `pan the Vocals 20% left; ${protection}`);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('"Vocals"') },
            ]);
        }
    );

    it('refuses a change to the Drum Bus a capitalized protection verb after a conjunction keeps', () => {
        const result = bridge(
            [gainCall(drums.id, { deltaDb: -3 }), gainCall(drumBus.id, { deltaDb: -3 })],
            'Turn the Drums and the Drum Bus down 3 dB but Keep the Drum Bus unchanged'
        );

        expect(result.actions).not.toContainEqual(gainAction(drumBus.id, { deltaDb: -3 }));
        expect(result.rejections).not.toEqual([]);
    });
});

describe('complete protection owners at every grounding boundary', () => {
    const collision = createTrack({ id: 'track-selected-name', name: 'Selected Track' });
    const project = { ...projectContext, tracks: [...projectContext.tracks, collision] };

    it.each(['Render', 'Export'])(
        'refuses a missing instruction-word owner %s on direct and atomic compiled routes',
        (owner) => {
            const prompt = `turn the Drums down 3 dB; leave the ${owner} bus alone`;

            expect(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt)).toMatchObject({
                actions: [],
                rejections: [{ reason: expect.stringContaining(owner) }],
            });
            for (const compiled of [false, true]) {
                expect(groundGainList(prompt, [drums], projectContext, compiled)).toMatchObject({
                    status: 'rejected',
                    rejectionReason: expect.stringContaining(owner),
                });
            }
            expect(bridgeCompiledGainList(prompt, [drums])).toMatchObject({
                actions: [],
                rejections: [{ reason: expect.stringContaining(owner) }],
            });
        }
    );

    it('admits a cut beside a known instruction-word protection owner on every route', () => {
        const render = createTrack({ id: 'track-render', name: 'Render', kind: 'bus' });
        const context = { ...projectContext, tracks: [...projectContext.tracks, render] };
        const prompt = 'turn the Drums down 3 dB; leave the Render bus alone';

        expect(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, context).actions).toEqual([
            gainAction(drums.id, { deltaDb: -3 }),
        ]);
        expect(bridgeCompiledGainList(prompt, [drums], context).rejections).toEqual([]);
        expect(groundGainList(prompt, [drums], context).status).toBe('grounded');
        expect(groundGainList(prompt, [drums], context, true).status).toBe('grounded');
    });

    it.each([null, drums.id])('gives reserved selection priority with selection %s', (selectedTrackId) => {
        const context = { ...project, selectedTrackId };
        const prompt = "turn the Drums down 3 dB; leave the selected track's fader alone";
        const direct = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, context);

        expect(direct.actions).toEqual([]);
        expect(direct.rejections).toEqual([
            {
                index: 0,
                name: '<batch>',
                reason: expect.stringContaining(selectedTrackId === null ? 'resolves to no' : 'leaves alone'),
            },
        ]);
        expect(groundGainList(prompt, [drums], context).status).toBe('rejected');
        expect(bridgeCompiledGainList(prompt, [drums], context).actions).toEqual([]);
        expect(groundGainList(prompt, [drums], context, true).status).toBe('rejected');
    });

    it('keeps quoted selection names literal on every route', () => {
        const prompt = 'turn the Drums down 3 dB; leave the fader of "Selected Track" alone';
        expect(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt, project).actions).toEqual([
            gainAction(drums.id, { deltaDb: -3 }),
        ]);
        expect(bridgeCompiledGainList(prompt, [drums], project).rejections).toEqual([]);
        expect(groundGainList(prompt, [drums], project).status).toBe('grounded');
        expect(groundGainList(prompt, [drums], project, true).status).toBe('grounded');
    });

    it('refuses a missing whole quoted owner on every route', () => {
        const prompt = 'turn the Drums down 3 dB; leave the fader of "Bass Amp" alone';
        const direct = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);
        expect(direct).toMatchObject({ actions: [], rejections: [{ reason: expect.stringContaining('"Bass Amp"') }] });
        expect(bridgeCompiledGainList(prompt, [drums]).actions).toEqual([]);
        expect(groundGainList(prompt, [drums]).status).toBe('rejected');
        expect(groundGainList(prompt, [drums], projectContext, true).status).toBe('rejected');
    });

    it.each(['Overall Level', 'Overall level'])(
        'grounds only the numeric Drums change beside unbound %s on every route',
        (quality) => {
            const prompt = `turn the Drums down 3 dB; keep the ${quality} the same`;
            for (const result of [
                bridge([gainCall(drums.id, { deltaDb: -3 })], prompt),
                bridgeCompiledGainList(prompt, [drums]),
            ]) {
                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
            }
            for (const compiled of [false, true]) {
                const result = groundGainList(prompt, [drums], projectContext, compiled);
                expect(result).toMatchObject({
                    status: 'grounded',
                    actions: [groundedGainAction(drums, { deltaDb: -3 })],
                });
                if (!compiled && result.status === 'grounded') {
                    expect(result.groundingBasis?.rootText).toBe(prompt);
                    expect(result.groundingBasis?.sources).toEqual([
                        { text: prompt, calls: [gainCall(drums.id, { deltaDb: -3 })] },
                    ]);
                }
            }
        }
    );

    it.each([
        ['turn Keys down 3 dB and keep Strings punchy', keys, projectWithStringsGroup],
        ['turn the Drums down 3 dB; leave the fader of "Bass DI" alone', drums, projectContext],
    ])('admits %s on direct and atomic routes', (prompt, track, context) => {
        expect(bridge([gainCall(track.id, { deltaDb: -3 })], prompt, context).actions).toEqual([
            gainAction(track.id, { deltaDb: -3 }),
        ]);
        expect(groundGainList(prompt, [track], context).status).toBe('grounded');
        if (prompt.includes('"Bass DI"')) {
            expect(bridgeCompiledGainList(prompt, [track], context).rejections).toEqual([]);
            expect(groundGainList(prompt, [track], context, true).status).toBe('grounded');
        }
    });

    it.each([
        ['turn the Drums down 3 dB; keep the overall level the same', drums, projectContext],
        ['turn the Drums down 3 dB; keep the OVERALL LEVEL the same', drums, projectContext],
        ['keep the Overall Level the same; turn the Drums down 3 dB', drums, projectContext],
        ['keep the Overall level the same; turn the Drums down 3 dB', drums, projectContext],
        ['turn Keys down 3 dB and keep Strings punchy', keys, projectWithStringsGroup],
    ])('admits %s on the compiled bridge and batch routes', (prompt, track, context) => {
        const bridged = bridgeCompiledGainList(prompt, [track], context);
        const batch = groundGainList(prompt, [track], context, true);

        expect({
            bridged: bridged.rejections,
            batch: batch.status === 'rejected' ? batch.rejectionReason : null,
        }).toEqual({
            bridged: [],
            batch: null,
        });
        expect(bridged.actions).toEqual([gainAction(track.id, { deltaDb: -3 })]);
        expect(batch).toMatchObject({ status: 'grounded', actions: [groundedGainAction(track, { deltaDb: -3 })] });
    });

    it.each(['Overall', 'Overall Level'])('keeps the actual %s track or its level protected on every route', (name) => {
        const overall = createTrack({ id: 'track-overall', name });
        const context = { ...projectContext, tracks: [...projectContext.tracks, overall] };
        const prompt = `turn the ${name} down 3 dB; keep the Overall Level the same`;
        for (const result of [
            bridge([gainCall(overall.id, { deltaDb: -3 })], prompt, context),
            bridgeCompiledGainList(prompt, [overall], context),
        ]) {
            expect(result.actions).toEqual([]);
            expect(result.rejections).not.toEqual([]);
        }
        for (const compiled of [false, true]) {
            expect(groundGainList(prompt, [overall], context, compiled).status).toBe('rejected');
        }
        const allowed = 'turn the Drums down 3 dB; keep the Overall Level the same';
        expect(bridgeCompiledGainList(allowed, [drums], context)).toMatchObject({
            actions: [gainAction(drums.id, { deltaDb: -3 })],
            rejections: [],
        });
        expect(groundGainList(allowed, [drums], context, true).status).toBe('grounded');
    });

    it('carries both same-name track and clip protections through compiled grounding', () => {
        const clip = {
            id: 'clip-overall-level',
            name: 'Overall Level',
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 8,
            noteCount: 0,
            locked: false,
        };
        const overall = createTrack({ id: 'track-overall-level', name: 'Overall Level' });
        const context = {
            ...projectContext,
            tracks: [createTrack({ id: drums.id, name: drums.name, clips: [clip] }), overall],
        };
        const prompt = 'turn the Drums down 3 dB; keep the Overall Level the same';
        expect(bridgeCompiledGainList(prompt, [drums], context)).toMatchObject({
            actions: [gainAction(drums.id, { deltaDb: -3 })],
            rejections: [],
        });
        const result = groundGainList(prompt, [drums], context, true);
        expect(result).toMatchObject({
            status: 'grounded',
            actions: [groundedGainAction(drums, { deltaDb: -3 })],
            protectionFacts: {
                protectedUnchanged: expect.arrayContaining([
                    { id: overall.id, name: overall.name },
                    { id: clip.id, name: clip.name },
                ]),
            },
        });
        for (const protection of [
            'keep the "Overall Level" track the same',
            'keep the fader of "Overall Level" the same',
        ]) {
            const qualifiedPrompt = `turn the Drums down 3 dB; ${protection}`;
            expect(groundGainList(qualifiedPrompt, [drums], context, true)).toMatchObject({
                status: 'rejected',
                rejectionReason:
                    'Provider action rejected: <batch>: Transform compilation includes a protected or unresolved target',
            });
            const qualified = groundGainList(qualifiedPrompt, [drums], context);
            expect(qualified.status).toBe('grounded');
            if (qualified.status !== 'grounded') {
                throw new Error('Expected the qualified restriction to leave the Drums gain eligible.');
            }
            expect(qualified.protectionFacts.protectedUnchanged).not.toContainEqual({ id: clip.id, name: clip.name });
            if (protection.includes('fader')) {
                expect(qualified.protectionFacts.protectedControls).toContainEqual({
                    trackId: overall.id,
                    operations: ['setTrackGain'],
                });
            } else {
                expect(qualified.protectionFacts.protectedUnchanged).toContainEqual({
                    id: overall.id,
                    name: overall.name,
                });
            }
        }
    });

    it.each(['Overall', 'Overall Level'])(
        'carries the actual %s clip protection beside the numeric Drums change',
        (name) => {
            const clip = {
                id: 'clip-overall',
                name,
                type: 'audio' as const,
                startBeat: 0,
                endBeat: 8,
                noteCount: 0,
                locked: false,
            };
            const context = {
                ...projectContext,
                tracks: [createTrack({ id: drums.id, name: drums.name, clips: [clip] })],
            };
            const prompt = 'turn the Drums down 3 dB; keep the Overall Level the same';
            expect(getApplicationProtectedObjects({ actions: [], context, prompt })).toContainEqual({
                id: clip.id,
                name,
            });
            expect(bridgeCompiledGainList(prompt, [drums], context)).toMatchObject({
                actions: [gainAction(drums.id, { deltaDb: -3 })],
                rejections: [],
            });
            for (const compiled of [false, true]) {
                const result = groundGainList(prompt, [drums], context, compiled);
                expect(result).toMatchObject({
                    status: 'grounded',
                    actions: [groundedGainAction(drums, { deltaDb: -3 })],
                });
                if (result.status !== 'grounded') {
                    throw new Error('Expected only the unprotected track fader to ground.');
                }
                expect(result.protectionFacts.protectedUnchanged).toContainEqual({ id: clip.id, name });
            }
        }
    );

    it.each([
        'keep the Missing clip unchanged',
        'keep the Missing clip the same',
        'keep the Missing track the same',
        'leave the fader of "Missing" alone',
        "leave the selected track's fader alone",
        'keep the Overall Level and the Missing clip the same',
    ])('retains the refusal for %s beside unbound overall level on compiled bridge and batch routes', (protection) => {
        const prompt = `turn the Drums down 3 dB; keep the Overall Level the same; ${protection}`;
        expect(bridgeCompiledGainList(prompt, [drums]).actions).toEqual([]);
        expect(groundGainList(prompt, [drums], projectContext, true).status).toBe('rejected');
    });

    it.each([
        'turn Drums down 3 dB; leave the fader of "Bass DI" and the Missing clip alone',
        'turn Drums down 3 dB; leave the fader of "Bass DI" alone with the Missing clip',
        'turn Drums down 3 dB; leave the fader of "Bass DI" alone; keep the Missing clip unchanged',
    ])('retains unread and mixed clip restrictions in %s', (prompt) => {
        expect(bridgeCompiledGainList(prompt, [drums]).actions).toEqual([]);
        expect(groundGainList(prompt, [drums], projectContext, true).status).toBe('rejected');
    });

    it.each([
        'turn the Drums down 3 dB and leave Drums alone except for the fader',
        'turn the Drums down 3 dB and keep Drums unchanged other than the gain',
    ])('retains the exception in the basis and application scope for %s', (prompt) => {
        const result = groundCompiledCommandBatch({
            toolCalls: [gainCall(drums.id, { deltaDb: -3 })],
            context: projectContext,
            prompt,
            projectRevision: undefined,
            workflowCapabilityId: undefined,
            compilerEvidence: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: prompt,
                constraints: [],
                scope: { targetIds: [drums.id], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                capabilityIds: ['setTrackGain'],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            },
        });
        expect(result.status).toBe('grounded');
        if (result.status !== 'grounded') {
            throw new Error('Expected the allowed gain to ground.');
        }
        expect(result.providerProposal?.scope).toEqual({
            targetIds: [drums.id],
            targetRanges: [],
            protectedTargetIds: [],
            protectedRanges: [],
        });
        expect(result.actions).toEqual([groundedGainAction(drums, { deltaDb: -3 })]);
        expect(result.groundingBasis?.protectedUnchanged).not.toContainEqual({ id: drums.id, name: drums.name });
        expect(result.groundingBasis?.protectedControls).toContainEqual({
            trackId: drums.id,
            operations: [],
            exceptOperations: ['setTrackGain'],
        });
        expect(
            getApplicationProtectedObjects({ prompt, context: projectContext, actions: result.actions })
        ).not.toContainEqual({ id: drums.id, name: drums.name });
    });

    it.each([
        'turn Drums down 3 dB; leave Drums alone except the fader; leave Drums alone except the pan',
        'turn Drums down 3 dB; keep the Drums fader as is; leave Drums alone except the fader',
        'turn Drums down 3 dB; leave Drums alone; leave Drums alone except the fader',
    ])('never lets an exception relax another protection in %s', (prompt) => {
        expect(bridge([gainCall(drums.id, { deltaDb: -3 })], prompt).actions).toEqual([]);
        expect(groundGainList(prompt, [drums]).status).toBe('rejected');
    });

    it('keeps pan protected after a fader carve-out on both direct and atomic routes', () => {
        const prompt = 'pan the Drums 20% left; leave the Drums alone except for the fader';
        const call = { name: 'setTrackPan', arguments: { trackId: drums.id, pan: -20 } };
        expect(bridge([call], prompt).actions).toEqual([]);
        expect(
            groundCompiledCommandBatch({
                toolCalls: [call],
                context: projectContext,
                prompt,
                projectRevision: undefined,
                workflowCapabilityId: undefined,
                compilerEvidence: undefined,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
            })
        ).toMatchObject({ status: 'rejected', rejectionReason: expect.stringContaining('"Drums"') });
    });

    it('keeps rename protected after a whole-track fader carve-out on direct and atomic routes', () => {
        const prompt = 'rename Drums to "Percussion" and leave Drums alone except for the fader';
        const call = { name: 'renameTrack', arguments: { trackId: drums.id, name: 'Percussion' } };
        expect(bridge([call], prompt).actions).toEqual([]);
        expect(
            groundCompiledCommandBatch({
                toolCalls: [call],
                context: projectContext,
                prompt,
                projectRevision: undefined,
                workflowCapabilityId: undefined,
                compilerEvidence: undefined,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
            })
        ).toMatchObject({ status: 'rejected', rejectionReason: expect.stringContaining('"Drums"') });
    });
});

describe('a coordinated level list whose level noun precedes its first member (#5344)', () => {
    it.each([
        'lower the volume of the Drums by 3 dB',
        'turn down the volume of the Drums by 3 dB',
        'lower the level of the Drums by 3 dB',
        'lower the gain of the Drums by 3 dB',
        'lower the fader of the Drums by 3 dB',
    ])('grounds the single-track head "%s"', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 })]);
    });

    it.each([
        'lower the volume of the Drums and the Bass by 3 dB',
        'turn down the volume of the Drums and the Bass by 3 dB',
        'lower the level of the Drums and the Bass by 3 dB',
        'lower the gain of the Drums and the Bass by 3 dB',
        'lower the fader of the Drums and the Bass by 3 dB',
    ])('grounds the same head for the list "%s"', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(drums.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it.each([
        'lower the volume of the Drums and the Bass by 3 dB except the last one',
        'lower the send of the Drums and the Bass by 3 dB',
        'lower the volume of the Drums and the Bass by 3 dB, but not the latter',
    ])('still refuses "%s"', (prompt) => {
        const result = bridge([gainCall(drums.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })], prompt);

        expect(result.actions).toEqual([]);
    });
});

describe('a protection of the rest of the mix, a plural pronoun or the selected tracks (#8573)', () => {
    const bassSelected = { ...projectContext, selectedTrackId: bass.id };

    it.each([
        'keep everything else unchanged',
        'keep everything unchanged',
        'keep the rest as it is',
        'keep the other tracks locked',
    ])('names every track but the Vocals as protected in "turn the Vocals down 3 dB and %s"', (protection) => {
        const prompt = `turn the Vocals down 3 dB and ${protection}`;

        expect(getApplicationProtectedObjects({ prompt, context: projectContext, actions: [] })).toEqual(
            [drums, bass, bassDi, keys, drumBus, master].map(({ id, name }) => ({ id, name }))
        );
    });

    it('keeps the stated change when only the target changes beside the rest kept unchanged', () => {
        const result = bridge(
            [gainCall(vocals.id, { deltaDb: -3 })],
            'turn the Vocals down 3 dB and keep everything else unchanged'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 })]);
    });

    // The other clips are the clip reader's: the rest-of-mix backstop leaves editing the named clip alone.
    it('grounds a velocity edit of the Loop clip beside "keep all other clips unchanged"', () => {
        const loop = { id: 'clip-loop', name: 'Loop', type: 'midi' as const, startBeat: 0, endBeat: 8, noteCount: 4 };
        const context = { ...projectContext, tracks: [{ ...drums, clipCount: 1, clips: [loop] }, vocals, master] };

        const result = bridge(
            [{ name: 'setAllVelocities', arguments: { clipId: loop.id, velocity: 96 } }],
            'set note velocities in Loop to 96, keep all other clips unchanged',
            context
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setAllVelocities', payload: { clipId: loop.id, velocity: 96 } }]);
    });

    // A noun the backstop does not know belongs to another reader, so the request grounds.
    it.each(['keep the other reverbs unchanged', 'keep the rest of the chorus unchanged'])(
        'grounds the Vocals cut beside "%s"',
        (protection) => {
            const result = bridge(
                [gainCall(vocals.id, { deltaDb: -3 })],
                `turn the Vocals down 3 dB and ${protection}`
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 })]);
        }
    );

    it.each(['keep them unchanged', 'keep them locked'])(
        'refuses "turn the Vocals down 3 dB and %s", naming the pronoun',
        (protection) => {
            const result = bridge(
                [gainCall(vocals.id, { deltaDb: -3 })],
                `turn the Vocals down 3 dB and ${protection}`,
                bassSelected
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('"them"') },
            ]);
        }
    );

    // A compiled list's own selector is held to the text left after the clauses the reader consumed, and
    // "but Vocals" after a closed protection is not one of them, so that list is refused, as on main.
    it.each([
        ['keep everything else exactly as it is', 'grounded'],
        ['keep everything else in the mix unchanged', 'grounded'],
        ['leave everything but Vocals alone', 'grounded'],
        ['leave everything alone but Vocals', 'rejected'],
        ['everything except Vocals stays the same', 'grounded'],
    ])('grounds the Vocals cut beside "%s", a compiled list being %s', (protection, listStatus) => {
        const prompt = `turn the Vocals down 3 dB, ${protection}`;

        const result = bridge([gainCall(vocals.id, { deltaDb: -3 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 })]);
        expect(getApplicationProtectedObjects({ prompt, context: projectContext, actions: [] })).toContainEqual({
            id: bass.id,
            name: bass.name,
        });
        expect(groundGainList(prompt, [vocals])).toMatchObject({
            status: 'grounded',
            actions: [groundedGainAction(vocals, { deltaDb: -3 })],
        });
        expect(groundGainList(prompt, [vocals], projectContext, true).status).toBe(listStatus);
    });

    // A plural pronoun and a collective no project track answers to are all that may still refuse.
    it.each([
        ['keep each one unchanged', '"each one"'],
        ['keep the other stuff unchanged', '"the other stuff"'],
    ])('refuses "turn the Vocals down 3 dB and %s", quoting %s', (protection, quoted) => {
        const result = bridge([gainCall(vocals.id, { deltaDb: -3 })], `turn the Vocals down 3 dB and ${protection}`);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: '<batch>', reason: expect.stringContaining(quoted) }]);
    });

    it.each(['keep the selected tracks unchanged', 'keep the selected tracks as they are'])(
        'blocks a Bass change beside "turn the Bass down 3 dB and %s" with Bass selected',
        (protection) => {
            const result = bridge(
                [gainCall(bass.id, { deltaDb: -3 })],
                `turn the Bass down 3 dB and ${protection}`,
                bassSelected
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Bass"') },
            ]);
        }
    );

    it('refuses the selected tracks kept unchanged with nothing selected, naming the phrase', () => {
        const result = bridge(
            [gainCall(vocals.id, { deltaDb: -3 })],
            'turn the Vocals down 3 dB and keep the selected tracks unchanged'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: '<batch>', reason: expect.stringContaining('selected tracks') },
        ]);
    });

    it('grounds a velocity edit of a clip on Bass beside the Vocals cut and the rest kept unchanged', () => {
        const loop = { id: 'clip-loop', name: 'Loop', type: 'midi' as const, startBeat: 0, endBeat: 8, noteCount: 4 };
        const context = {
            ...projectContext,
            tracks: [drums, { ...bass, clipCount: 1, clips: [loop] }, vocals, master],
        };

        const result = bridge(
            [
                gainCall(vocals.id, { deltaDb: -3 }),
                { name: 'setAllVelocities', arguments: { clipId: loop.id, velocity: 96 } },
            ],
            'turn the Vocals down 3 dB and set note velocities in Loop to 96, keep everything else unchanged',
            context
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            gainAction(vocals.id, { deltaDb: -3 }),
            { type: 'setAllVelocities', payload: { clipId: loop.id, velocity: 96 } },
        ]);
    });

    it('grounds a Bass change the carve-out leaves out of the rest', () => {
        const result = bridge(
            [gainCall(vocals.id, { deltaDb: -3 }), gainCall(bass.id, { deltaDb: -3 })],
            'turn the Vocals down 3 dB and the Bass down 3 dB, keep everything else unchanged except Bass'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });
});

// An instruction after a protection is not judged as part of it, so the request reads as without it.
describe('a collective protection with an instruction after it protects nothing (#8573)', () => {
    const bassSelected = { ...projectContext, selectedTrackId: bass.id };
    const cut = 'turn the Vocals down 3 dB';
    const vocalsCut = gainCall(vocals.id, { deltaDb: -3 });
    const vocalsCutAction = gainAction(vocals.id, { deltaDb: -3 });
    const panBass = {
        call: { name: 'setTrackPan', arguments: { trackId: bass.id, pan: -20 } },
        action: { type: 'setTrackPan', payload: { trackId: bass.id, pan: -20 } },
    };
    const panDrums = {
        call: { name: 'setTrackPan', arguments: { trackId: drums.id, pan: -20 } },
        action: { type: 'setTrackPan', payload: { trackId: drums.id, pan: -20 } },
    };

    it.each([
        { prompt: `${cut}, keep everything else unchanged, pan the selected track 20% left`, later: panBass },
        { prompt: `${cut} and don't touch anything else, pan Drums 20% left`, later: panDrums },
        { prompt: `${cut} without changing anything else and pan Drums 20% left`, later: panDrums },
        { prompt: `${cut}, no changes to anything else, pan Drums 20% left`, later: panDrums },
        { prompt: `Don't touch anything else, pan Drums 20% left and ${cut}`, later: panDrums },
    ])('grounds both changes of "$prompt"', ({ prompt, later }) => {
        const result = bridge([vocalsCut, later.call], prompt, bassSelected);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([vocalsCutAction, later.action]);
    });

    it('grounds a compiled list of the cut stated before the kept rest and the cut stated after it', () => {
        const prompt = `${cut}, keep everything else unchanged, turn the Drums down 3 dB`;

        const result = bridgeCompiledGainList(prompt, [vocals, drums], bassSelected);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([vocalsCutAction, gainAction(drums.id, { deltaDb: -3 })]);
    });
});

// "keep it simple" has no closing word, so its slot runs on over the change stated after it.
describe('only the final collective protection counts as one (#8573)', () => {
    const vocalsCut = gainCall(vocals.id, { deltaDb: -3 });
    const vocalsCutAction = gainAction(vocals.id, { deltaDb: -3 });
    const drumsMute = { name: 'muteTrack', arguments: { trackId: drums.id, muted: true } };
    const drumsMuteAction = { type: 'muteTrack', payload: { trackId: drums.id, muted: true } };
    const protectedNames = (prompt: string) =>
        getApplicationProtectedObjects({ prompt, context: projectContext, actions: [] }).map((object) => object.name);
    const asideAndMute = 'turn the Vocals down 3 dB, keep it simple, mute Drums, keep everything else unchanged';

    it('grounds both changes around an earlier "keep it simple"', () => {
        const result = bridge([vocalsCut, drumsMute], asideAndMute);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([vocalsCutAction, drumsMuteAction]);
    });

    it('grounds both changes of a compiled list around an earlier "keep it simple"', () => {
        const items = [
            { id: 'cut', name: 'setTrackGain', arguments: { deltaDb: -3 }, track: vocals.name },
            { id: 'mute', name: 'muteTrack', arguments: { muted: true }, track: drums.name },
        ];
        const compiled = compileArbitraryCommandList({
            context: projectContext,
            revision: 'revision-coordinated-level',
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan: {
                            semantic: { classification: 'simple', uncertainty: [] },
                            objective: asideAndMute,
                            constraints: [],
                            scope: {
                                targetIds: [vocals.id, drums.id],
                                targetRanges: [],
                                protectedTargetIds: [],
                                protectedRanges: [],
                            },
                            capabilityIds: [],
                            assetIds: [],
                            alternatives: [],
                            validationStrategy: [],
                            stoppingConditions: [],
                        },
                        list: {
                            schemaVersion: 1,
                            items: items.map(({ track, ...item }) => ({
                                ...item,
                                selector: {
                                    targetArgument: 'trackId',
                                    entity: 'track',
                                    where: { name: track },
                                    quantity: { unit: 'targets', exactly: 1 },
                                },
                            })),
                        },
                    },
                },
            ],
        });
        if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
            throw new Error(`Expected the list to compile: ${JSON.stringify(compiled)}`);
        }

        const result = bridgeGroundedLlmToolCalls({
            calls: compiled.compilerEvidence.commands,
            compilerEvidence: compiled.compilerEvidence,
            context: projectContext,
            projectRevision: 'revision-coordinated-level',
            prompt: asideAndMute,
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([vocalsCutAction, drumsMuteAction]);
    });

    it('keeps an earlier "keep Bass unchanged" as the protection of the Bass', () => {
        const bassMute = { name: 'muteTrack', arguments: { trackId: bass.id, muted: true } };
        const prompt = 'mute Drums, keep Bass unchanged, keep everything else unchanged';
        const asked = 'mute Drums, mute Bass, keep Bass unchanged, keep everything else unchanged';

        expect(protectedNames(prompt)).toContain('Bass');
        expect(bridge([drumsMute, bassMute], prompt).actions).toEqual([]);
        expect(bridge([drumsMute, bassMute], asked).rejections).toEqual([
            { index: 0, name: '<batch>', reason: expect.stringContaining('Request changes "Bass"') },
        ]);
    });

    it('reads one aside with no instruction after it as on main', () => {
        const prompt = 'turn the Vocals down 3 dB, preserving headroom, keep everything else unchanged';

        const result = bridge([vocalsCut], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([vocalsCutAction]);
        expect(protectedNames(prompt)).toEqual([]);
    });

    it('leaves the Bass of an earlier "keep Bass punchy" out of the rest and still protects the Drums', () => {
        const prompt = 'turn the Vocals down 3 dB, keep Bass punchy, keep everything else unchanged';

        expect(protectedNames(prompt)).toContain('Drums');
        expect(protectedNames(prompt)).not.toContain('Bass');
    });
});

describe('a request that also points at something it does not name protects nothing collectively (#8573)', () => {
    const hit = { id: 'clip-hit', name: 'Hit', type: 'midi' as const, startBeat: 0, endBeat: 8, noteCount: 4 };
    const snare = createTrack({ id: 'track-snare', name: 'Snare', clips: [hit] });
    const rhythm = { id: 'vca-rhythm', name: 'Rhythm', gain: 1, muted: false, trackIds: [drums.id, snare.id] };
    const mix = {
        ...projectContext,
        tracks: [drums, bass, vocals, snare, master],
        vcaGroups: [rhythm],
        selectedClipId: hit.id,
        selectedClipIds: [hit.id],
    };
    const vocalsCut = gainCall(vocals.id, { deltaDb: -3 });
    const vocalsCutAction = gainAction(vocals.id, { deltaDb: -3 });
    const rest = 'keep everything else unchanged';
    const selections = [bass.id, snare.id, null];

    const readAll = (prompt: string, context: ProjectContext) => {
        const { unresolved, unreadHeldClauses, protectedTrackIds, protectedControls } = readExplicitProtections(
            prompt,
            context
        );
        return { unresolved, unreadHeldClauses, protectedTrackIds, protectedControls };
    };
    const nothing = { unresolved: [], unreadHeldClauses: [], protectedTrackIds: [], protectedControls: [] };

    it.each([
        {
            prompt: `turn the Vocals down 3 dB and delete the selected clip, ${rest}`,
            call: { name: 'removeClip', arguments: { clipId: hit.id } },
            action: { type: 'removeClip', payload: { clipId: hit.id } },
        },
        {
            prompt: `turn the Vocals down 3 dB and split the selected clip at beat 4, ${rest}`,
            call: { name: 'splitClip', arguments: { clipId: hit.id, beat: 4 } },
            action: { type: 'splitClip', payload: { clipId: hit.id, beat: 4 } },
        },
        {
            prompt: `turn the Vocals down 3 dB and set the Rhythm VCA gain to 60%, ${rest}`,
            call: { name: 'setVcaGain', arguments: { vcaGroupId: rhythm.id, gain: 0.6 } },
            action: { type: 'setVcaGain', payload: { vcaGroupId: rhythm.id, gain: 0.6 } },
        },
        {
            prompt: `turn the Vocals down 3 dB and assign the Bass to the Rhythm VCA, ${rest}`,
            call: { name: 'assignToVca', arguments: { trackId: bass.id, vcaGroupId: rhythm.id } },
            action: { type: 'assignToVca', payload: { trackId: bass.id, vcaGroupId: rhythm.id } },
        },
    ])('reads and grounds "$prompt" as if it stated no protection', ({ prompt, call, action }) => {
        for (const selectedTrackId of selections) {
            const context = { ...mix, selectedTrackId };

            const result = bridge([vocalsCut, call], prompt, context);

            expect(readAll(prompt, context)).toEqual(nothing);
            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([vocalsCutAction, action]);
        }
    });

    it.each([bass.id, snare.id])('grounds a turn down of the selected %s as if it stated no protection', (selected) => {
        const prompt = `turn down the selected track 2 dB to match the Snare, ${rest}`;
        const context = { ...mix, selectedTrackId: selected };

        const result = bridge([gainCall(selected, { deltaDb: -2 })], prompt, context);

        expect(readAll(prompt, context)).toEqual(nothing);
        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(selected, { deltaDb: -2 })]);
    });

    it.each([bass.id, snare.id])('grounds a pan of the selected %s as if it stated no protection', (selected) => {
        const prompt = `turn the Vocals down 3 dB and pan the selected track 25% left, ${rest}`;
        const context = { ...mix, selectedTrackId: selected };

        const result = bridge(
            [vocalsCut, { name: 'setTrackPan', arguments: { trackId: selected, pan: -25 } }],
            prompt,
            context
        );

        expect(readAll(prompt, context)).toEqual(nothing);
        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            vocalsCutAction,
            { type: 'setTrackPan', payload: { trackId: selected, pan: -25 } },
        ]);
    });

    // Main refuses this call as ungrounded too.
    it('reads "it" beside the rest kept unchanged as if it stated no protection', () => {
        const prompt = `turn it down 2 dB to match the Snare, ${rest}`;

        for (const selectedTrackId of selections) {
            const context = { ...mix, selectedTrackId };

            const result = bridge([gainCall(bass.id, { deltaDb: -2 })], prompt, context);

            expect(readAll(prompt, context)).toEqual(nothing);
            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: NOT_GROUNDED }]);
        }
    });

    it('reads nothing collective beside a role family the request states', () => {
        const kick = {
            ...createTrack({ id: 'track-kick', name: 'Kick' }),
            canonicalRole: { role: 'kick', source: 'user', evidence: 'test' },
        };
        const prompt = `turn the drums down 3 dB to match the Vocals and ${rest}`;

        for (const selectedTrackId of selections) {
            const context = { ...mix, tracks: [kick, bass, vocals, snare, master], selectedTrackId };

            expect(readAll(prompt, context)).toEqual(nothing);
        }
    });
});

describe('the rest of the mix stays protected beside a named target alone (#8573)', () => {
    const snare = createTrack({ id: 'track-snare', name: 'Snare' });
    const mix = { ...projectContext, tracks: [drums, bass, vocals, snare, master], selectedTrackId: bass.id };
    const protectedNames = (prompt: string) =>
        getApplicationProtectedObjects({ prompt, context: mix, actions: [] }).map((object) => object.name);
    const vocalsCut = gainCall(vocals.id, { deltaDb: -3 });
    const rest = 'keep everything else unchanged';

    it.each([
        'turn the Vocals down 3 dB, everything else stays as it is',
        'turn the Vocals down 3 dB and the other tracks stay as they are',
        // A clause before the protection that names no target of its own.
        "don't change it, turn the Vocals down 3 dB and keep everything else unchanged",
        'turn the Vocals down 3 dB, keep it simple and keep everything else unchanged',
    ])('grounds the Vocals cut and reads no protection in "%s", as on main', (prompt) => {
        const result = bridge([vocalsCut], prompt, mix);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 })]);
        expect(protectedNames(prompt)).toEqual([]);
    });

    it('protects the Vocals alone when the stay clause asks for no change at all', () => {
        expect(protectedNames('Vocals and the other tracks stay as they are')).toEqual(['Vocals']);
    });

    it('keeps the selected Bass protected beside the Vocals cut and refuses an added Bass call as ungrounded', () => {
        const prompt = `turn the Vocals down 3 dB, ${rest}`;

        const result = bridge([vocalsCut, gainCall(bass.id, { deltaDb: -3 })], prompt, mix);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: NOT_GROUNDED },
            { index: 1, name: 'setTrackGain', reason: NOT_GROUNDED },
        ]);
        expect(protectedNames(prompt)).toEqual(['Drums', 'Bass', 'Snare', 'Master']);
    });

    // A selection phrase in a protection clause, its closing words included, points at nothing to change.
    it('keeps the selected Bass protected in "turn the Vocals down 3 dB and keep the rest as it is"', () => {
        expect(protectedNames('turn the Vocals down 3 dB and keep the rest as it is')).toContain('Bass');
    });

    it('reads no protection in "turn the Vocals down 3 dB. The rest stays as it is", as on main', () => {
        expect(protectedNames('turn the Vocals down 3 dB. The rest stays as it is')).toEqual([]);
    });

    it('keeps the selected track protected when the protection itself names it', () => {
        expect(protectedNames('turn the Vocals down 3 dB and keep the selected track unchanged')).toEqual(['Bass']);
    });

    it('protects nothing when the selection is all the request names', () => {
        const prompt = `make it louder, ${rest}`;

        const result = bridge([gainCall(bass.id, { deltaDb: 2 })], prompt, mix);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: 'Target trackId is not grounded in the user request' },
        ]);
        expect(protectedNames(prompt)).toEqual([]);
    });

    describe('beside a figure-first percent list', () => {
        const prompt = `set the volume to 75% on Vocals and 60% on Drums, ${rest}`;
        const vocalsLevel = gainCall(vocals.id, { gain: 0.75 });
        const drumsLevel = gainCall(drums.id, { gain: 0.6 });

        it('refuses both levels and protects the unnamed tracks', () => {
            const result = bridge([vocalsLevel, drumsLevel], prompt, mix);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: NOT_GROUNDED },
                { index: 1, name: 'setTrackGain', reason: NOT_GROUNDED },
            ]);
            expect(protectedNames(prompt)).toEqual(['Bass', 'Snare', 'Master']);
        });

        // Parity with main, a known defect: a lone call for the first member applies one level of two.
        it('applies the Vocals level when it is the only call', () => {
            const result = bridge([vocalsLevel], prompt, mix);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
        });

        it('refuses the Drums level when it is the only call', () => {
            const result = bridge([drumsLevel], prompt, mix);

            expect(result.actions).toEqual([]);
            expect(result.rejections).not.toEqual([]);
        });
    });
});

describe('a stay clause with no opening words is read as on main (#8573)', () => {
    const snare = createTrack({ id: 'track-snare', name: 'Snare' });
    const mix = { ...projectContext, tracks: [drums, bass, vocals, snare, master] };
    const protectedNames = (prompt: string) =>
        getApplicationProtectedObjects({ prompt, context: mix, actions: [] }).map((object) => object.name);
    const vocalsCut = gainCall(vocals.id, { deltaDb: -3 });
    const bassCut = gainCall(bass.id, { deltaDb: -3 });
    const panCall = (trackId: string, pan: number): ProviderCalls[number] => ({
        name: 'setTrackPan',
        arguments: { trackId, pan },
    });
    const cuts = 'turn the Vocals down 3 dB and the Bass down 3 dB';

    it.each([
        'turn the Vocals down 3 dB, and everything else stays unchanged',
        'turn the Vocals down 3 dB, and the rest stays as it is',
        'turn the Vocals down 3 dB, and everything else should not change',
    ])('runs the Vocals cut in "%s"', (prompt) => {
        const result = bridge([vocalsCut], prompt, mix);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 })]);
        expect(protectedNames(prompt)).toEqual([]);
    });

    it.each([
        `${cuts}, everything else stays unchanged`,
        `${cuts}, the rest unchanged`,
        `${cuts}, the others stay unchanged`,
        'turn the Vocals down 3 dB and turn the Bass down 3 dB so they are the same',
        'turn the Vocals down 3 dB and turn the Bass down 3 dB so both are the same',
    ])('runs both cuts in "%s"', (prompt) => {
        const result = bridge([vocalsCut, bassCut], prompt, mix);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
        expect(protectedNames(prompt)).toEqual([]);
    });

    it('runs the Bass boost beside the Vocals cut and a stay clause', () => {
        const prompt = 'turn the Vocals down 3 dB and the Bass up 2 dB, everything else stays unchanged';

        const result = bridge([vocalsCut, gainCall(bass.id, { deltaDb: 2 })], prompt, mix);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: 2 })]);
    });

    it('runs both pans beside "everything else should not change"', () => {
        const prompt = 'pan the Vocals 25% left and the Bass 25% right, everything else should not change';

        const result = bridge([panCall(vocals.id, -25), panCall(bass.id, 25)], prompt, mix);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'setTrackPan', payload: { trackId: vocals.id, pan: -25 } },
            { type: 'setTrackPan', payload: { trackId: bass.id, pan: 25 } },
        ]);
    });

    it('runs a compiled list of both cuts beside a stay clause', () => {
        const prompt = `${cuts}, everything else stays unchanged`;

        const result = bridgeCompiledGainList(prompt, [vocals, bass], mix);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
    });

    it('runs both cuts beside a kept rest and the Drums stating they stay', () => {
        const prompt = `${cuts}, Drums stay unchanged, keep everything else unchanged`;

        const result = bridge([vocalsCut, bassCut], prompt, mix);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { deltaDb: -3 }), gainAction(bass.id, { deltaDb: -3 })]);
        expect(protectedNames(prompt)).toEqual(['Drums', 'Snare', 'Master']);
    });
});

describe('a refinement keeps the rest of the mix inert on every route (#8573)', () => {
    const cardFacts = { protectedUnchanged: [], protectedControls: [] };
    const protections = [
        'leave everything but Bass alone',
        'keep everything else exactly as it is',
        'keep everything else unchanged',
    ];
    const cards = [
        ['recorded protections', { refinementProtections: cardFacts }],
        ['no recorded protections', { refines: true }],
    ] as const;

    it.each(cards)('grounds direct and compiled refinements of a card with %s', (_name, card) => {
        for (const protection of protections) {
            for (const compiled of [false, true]) {
                const result = groundGainList(
                    `turn the Vocals down 3 dB, ${protection}`,
                    [vocals],
                    projectContext,
                    compiled,
                    card
                );

                expect(result).toMatchObject({
                    status: 'grounded',
                    actions: [groundedGainAction(vocals, { deltaDb: -3 })],
                    protectionFacts: { protectedUnchanged: [] },
                });
            }
        }
    });

    it('keeps no compiled target protected for the rest of the mix in a refinement', () => {
        const readProtectedIds = (refines: boolean) =>
            getCompiledTargetProtectedIds({
                capability: 'track',
                compilerExcludedIds: new Set<string>(),
                context: projectContext,
                getTrackOwnedObjectIds: () => [],
                negatedActionRanges: [],
                prompt: 'turn the Vocals down 3 dB, keep everything else unchanged',
                readWithNamedOwners: (read, query) =>
                    read(query.text, query.capability, query.context, query.dependencyId),
                refines,
                restrictionRanges: [],
            }).protectedIds;

        expect(readProtectedIds(true)).toEqual(new Set());
        expect(readProtectedIds(false)).toContain(drums.id);
    });

    it('keeps the rest of the mix off the scope of a compiled refinement', () => {
        const prompt = 'turn the Vocals down 3 dB, keep everything else unchanged';
        const result = groundGainList(prompt, [vocals], projectContext, true, {
            refinementProtections: cardFacts,
            providerProposal: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: prompt,
                constraints: [],
                scope: { targetIds: [vocals.id], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                capabilityIds: ['setTrackGain'],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            },
        });

        expect(result).toMatchObject({
            status: 'grounded',
            providerProposal: { scope: { protectedTargetIds: [] } },
        });
    });
});

describe('a compiled list reaching tracks the request does not name (#8573)', () => {
    const guitar = createTrack({ id: 'track-guitar', name: 'Guitar' });
    const piano = createTrack({ id: 'track-piano', name: 'Piano' });
    const context = {
        ...projectContext,
        tracks: [guitar, piano, vocals, master],
        availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
    };

    it('grounds an EQ on every audio track beside the Vocals cut and "keep everything else unchanged"', () => {
        const prompt = 'turn Vocals down 3 dB; add an EQ to every audio track; keep everything else unchanged';
        const compiled = compileArbitraryCommandList({
            context,
            revision: 'revision-coordinated-level',
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan: {
                            semantic: { classification: 'simple', uncertainty: [] },
                            objective: prompt,
                            constraints: [],
                            scope: {
                                targetIds: [guitar.id, piano.id, vocals.id],
                                targetRanges: [],
                                protectedTargetIds: [],
                                protectedRanges: [],
                            },
                            capabilityIds: [],
                            assetIds: [],
                            alternatives: [],
                            validationStrategy: [],
                            stoppingConditions: [],
                        },
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'cut',
                                    name: 'setTrackGain',
                                    arguments: { deltaDb: -3 },
                                    selector: {
                                        targetArgument: 'trackId',
                                        entity: 'track',
                                        where: { name: vocals.name },
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                },
                                {
                                    id: 'eq',
                                    name: 'addDevice',
                                    arguments: { deviceType: 'builtin-eq' },
                                    selector: {
                                        targetArgument: 'trackId',
                                        entity: 'track',
                                        where: { kind: 'audio' },
                                        quantity: { unit: 'targets', exactly: 3 },
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
        });
        if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
            throw new Error(`Expected the list to compile: ${JSON.stringify(compiled)}`);
        }

        const result = bridgeGroundedLlmToolCalls({
            calls: compiled.compilerEvidence.commands,
            compilerEvidence: compiled.compilerEvidence,
            context,
            projectRevision: 'revision-coordinated-level',
            prompt,
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions.map(({ type }) => type)).toEqual(['setTrackGain', 'addDevice', 'addDevice', 'addDevice']);
    });
});

// Neither is a track or anything on one, so the clause that names it has no target of its own.
describe('a clause naming only a lane or a marker protects nothing collectively (#8573)', () => {
    const rest = 'keep everything else unchanged';
    const vocalsCut = gainCall(vocals.id, { deltaDb: -3 });

    it('grounds the Vocals cut and the disabling of a lane on the Bass', () => {
        const prompt = `turn Vocals down 3 dB and disable automation lane Sweep, ${rest}`;
        const context: ProjectContext = {
            ...projectContext,
            automationLanes: [
                {
                    id: 'lane-sweep',
                    trackId: bass.id,
                    parameterId: 'gain',
                    name: 'Sweep',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [{ beat: 0, value: 0.8, curve: 'linear' }],
                },
            ],
        };

        const result = groundGainList(prompt, [vocals], context, false, {
            toolCalls: [
                vocalsCut,
                { name: 'setAutomationLaneEnabled', arguments: { laneId: 'lane-sweep', enabled: false } },
            ],
        });

        expect(result).toMatchObject({
            status: 'grounded',
            actions: [
                groundedGainAction(vocals, { deltaDb: -3 }),
                { type: 'setAutomationLaneEnabled', payload: { laneId: 'lane-sweep', enabled: false } },
            ],
        });
    });

    it('reads no protection and grounds the Vocals cut beside the removal of a marker', () => {
        const prompt = `turn Vocals down 3 dB and remove marker Chorus at beat 16, ${rest}`;
        const context = { ...projectContext, markers: [{ id: 'marker-chorus', name: 'Chorus', beat: 16 }] };

        const result = bridgeGroundedLlmToolCalls({
            calls: [vocalsCut, { name: 'removeMarker', arguments: { beat: 16, name: 'Chorus' } }],
            prompt,
            context,
            markerSignatures: [{ markerId: 'marker-chorus', beat: 16, name: 'Chorus' }],
            sectionSignatures: [],
        });

        expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([]);
        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            gainAction(vocals.id, { deltaDb: -3 }),
            { type: 'removeMarker', payload: { markerId: 'marker-chorus' } },
        ]);
    });
});

describe('a request that names no target track reads as before (#8573)', () => {
    const bassSelected = { ...projectContext, selectedTrackId: bass.id };

    it.each([
        'set the tempo to 90 bpm, keep everything else unchanged',
        'set the tempo to 90 bpm and keep them unchanged',
        'set the tempo to 90 bpm, leave everything but Bass alone',
    ])('grounds the tempo change of "%s"', (prompt) => {
        for (const context of [projectContext, bassSelected]) {
            const result = bridge([{ name: 'setTempo', arguments: { bpm: 90 } }], prompt, context);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([{ type: 'setTempo', payload: { bpm: 90 } }]);
        }
    });
});

describe('a track level stated before a figure-first percent list', () => {
    // The Drums level has no call, so a list that grounds only the two percent calls drops it silently.
    const rows = [
        {
            prompt: 'set Drums to -6 dB; set the volume to 35% on Vocals and 90% on Keys',
            tracks: [vocals, keys],
            values: { [vocals.id]: 0.35, [keys.id]: 0.9 },
        },
        {
            prompt: '-3 dB on Drums then set the volume to 75% for Vocals; 75% for Bass',
            tracks: [vocals, bass],
            values: { [vocals.id]: 0.75, [bass.id]: 0.75 },
        },
        {
            prompt: 'set Drums to -6 dB; please set the volume to 35 % on the Vocals track; 90 % on the Keys track',
            tracks: [vocals, keys],
            values: { [vocals.id]: 0.35, [keys.id]: 0.9 },
        },
    ];

    it.each(rows)('refuses both percent calls on the direct route in "$prompt"', ({ prompt, tracks, values }) => {
        const result = bridge(
            tracks.map((track) => gainCall(track.id, { gain: values[track.id] ?? 0 })),
            prompt
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(2));
    });
});

describe('a pure percent list states one figure per track', () => {
    const groundedRows = [
        {
            prompt: 'set the volume to 75% on Vocals and 60% on Drums',
            tracks: [vocals, drums],
            gains: [0.75, 0.6],
        },
        {
            prompt: 'set the volume to 75% on Vocals, 60% on Drums',
            tracks: [vocals, drums],
            gains: [0.75, 0.6],
        },
        {
            prompt: 'set the volume to 75% for Vocals, 60% for the Drums track',
            tracks: [vocals, drums],
            gains: [0.75, 0.6],
        },
        {
            prompt: 'set the volume to 75% on Vocals, 60% on Drums, 50% on Keys',
            tracks: [vocals, drums, keys],
            gains: [0.75, 0.6, 0.5],
        },
        {
            prompt: 'set the volume to 75% on Vocals, Drums to 60%, 50% on Keys',
            tracks: [vocals, drums, keys],
            gains: [0.75, 0.6, 0.5],
        },
        {
            prompt: 'set the volume to 75 % on Vocals, 60 % on Drums',
            tracks: [vocals, drums],
            gains: [0.75, 0.6],
        },
        {
            prompt: 'set the volume to 75% on Vocals, please, 60% on Drums',
            tracks: [vocals, drums],
            gains: [0.75, 0.6],
        },
    ];

    it.each(groundedRows)('grounds each track at its own figure on the direct route in "$prompt"', (row) => {
        const result = bridge(
            row.tracks.map((track, index) => gainCall(track.id, { gain: row.gains[index] ?? 0 })),
            row.prompt
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual(
            row.tracks.map((track, index) => gainAction(track.id, { gain: row.gains[index] ?? 0 }))
        );
    });

    it.each(groundedRows)('grounds each track at its own figure on the compiled route in "$prompt"', (row) => {
        const result = bridgeCompiledGainList(row.prompt, row.tracks, projectContext, (track) => ({
            gain: row.gains[row.tracks.indexOf(track)] ?? 0,
        }));

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual(
            row.tracks.map((track, index) => gainAction(track.id, { gain: row.gains[index] ?? 0 }))
        );
    });

    const twoMemberPrompt = 'set the volume to 75% on Vocals and 60% on Drums';

    it('refuses every call when the Drums call is omitted', () => {
        const result = bridge([gainCall(vocals.id, { gain: 0.75 })], twoMemberPrompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(1));
    });

    it('refuses every call when the Drums call is omitted from the compiled list', () => {
        const result = bridgeCompiledGainList(twoMemberPrompt, [vocals], projectContext, () => ({ gain: 0.75 }));

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(1));
    });

    it('grounds no track when the values are swapped between them', () => {
        const result = bridge(
            [gainCall(vocals.id, { gain: 0.6 }), gainCall(drums.id, { gain: 0.75 })],
            twoMemberPrompt
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(2));
    });

    it('grounds no track when the compiled values are swapped between them', () => {
        const result = bridgeCompiledGainList(twoMemberPrompt, [vocals, drums], projectContext, (track) => ({
            gain: track.id === vocals.id ? 0.6 : 0.75,
        }));

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(2));
    });

    it('refuses every call when a track is named twice', () => {
        const result = bridge(
            [gainCall(vocals.id, { gain: 0.75 }), gainCall(vocals.id, { gain: 0.6 })],
            'set the volume to 75% on Vocals, 60% on Vocals'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(2));
    });

    it('takes main reading when another clause follows the list', () => {
        const result = bridge(
            [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
            'set the volume to 75% on Vocals, 60% on Drums, mute Bass'
        );

        // Main refuses both calls as ungrounded: the trailing mute clause keeps the list from being read as pure.
        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    describe.each([
        { joiner: ' and ', prompt: 'set the volume to 75% on Vocals, 60% on Drums and 50% on Bass' },
        { joiner: ', and ', prompt: 'set the volume to 75% on Vocals, 60% on Drums, and 50% on Bass' },
        { joiner: ' then ', prompt: 'set the volume to 75% on Vocals, 60% on Drums then 50% on Bass' },
        { joiner: ' and then ', prompt: 'set the volume to 75% on Vocals, 60% on Drums and then 50% on Bass' },
    ])('a three member list joined by "$joiner"', ({ prompt }) => {
        const tracks = [vocals, drums, bass];
        const threeGainCalls = (vocalsGain: number, drumsGain: number, bassGain: number) => [
            gainCall(vocals.id, { gain: vocalsGain }),
            gainCall(drums.id, { gain: drumsGain }),
            gainCall(bass.id, { gain: bassGain }),
        ];

        it('grounds each track at its own figure on the direct route', () => {
            const result = bridge(threeGainCalls(0.75, 0.6, 0.5), prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(vocals.id, { gain: 0.75 }),
                gainAction(drums.id, { gain: 0.6 }),
                gainAction(bass.id, { gain: 0.5 }),
            ]);
        });

        it('refuses every call when the first two figures are swapped', () => {
            const result = bridge(threeGainCalls(0.6, 0.75, 0.5), prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(3));
        });

        it('refuses every call when the head figure is repeated for Drums', () => {
            const result = bridge(threeGainCalls(0.75, 0.75, 0.5), prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(3));
        });

        it('grounds each track at its own figure on the compiled route', () => {
            const gains: Record<string, number> = { [vocals.id]: 0.75, [drums.id]: 0.6, [bass.id]: 0.5 };
            const result = bridgeCompiledGainList(prompt, tracks, projectContext, (track) => ({
                gain: gains[track.id] ?? 0,
            }));

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual(tracks.map((track) => gainAction(track.id, { gain: gains[track.id] ?? 0 })));
        });

        it('grounds no track on the compiled route when the first two figures are swapped', () => {
            const gains: Record<string, number> = { [vocals.id]: 0.6, [drums.id]: 0.75, [bass.id]: 0.5 };
            const result = bridgeCompiledGainList(prompt, tracks, projectContext, (track) => ({
                gain: gains[track.id] ?? 0,
            }));

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(3));
        });
    });

    describe.each([
        { prompt: 'set the volume to 75% on Vocals, 60% on Drums, the Bass track to 50%' },
        { prompt: 'set the volume to 75 % on Vocals, 60 % on Drums, Bass to 50 %' },
        { prompt: 'set the volume to 75% on Vocals, 60% on Drums, Bass at 50 %' },
    ])('a name-first member no call answers in "$prompt"', ({ prompt }) => {
        it('refuses every call when the Bass call is omitted', () => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });
    });

    it('takes main reading when the master is a member of the list', () => {
        const result = bridge(
            [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
            'set the volume to 75% on Vocals, 60% on Drums, 90% on the master'
        );

        // Main refuses both calls: the master's own level has no call, so the list is no pure percent list.
        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    describe('a list naming Bass DI beside a track called Bass', () => {
        const prompt = 'set the volume to 75% on Vocals and 60% on Drums and 50% on Bass DI';
        const gains: Record<string, number> = { [vocals.id]: 0.75, [drums.id]: 0.6, [bassDi.id]: 0.5 };

        it('refuses every call on the direct route when one call is ungrounded', () => {
            const result = bridge(
                [
                    gainCall(vocals.id, { gain: 0.75 }),
                    gainCall(drums.id, { gain: 0.6 }),
                    gainCall(bassDi.id, { gain: 0.5 }),
                ],
                prompt
            );

            expect(result.actions).toEqual([]);
            // Both earlier calls are refused through the whole list; the Bass DI call itself is ungrounded.
            expect(result.rejections).toEqual([
                gainRejection(0, 'Target trackId is ambiguous in the user request'),
                gainRejection(1, 'Target trackId is ambiguous in the user request'),
                gainRejection(2),
            ]);
        });

        it('grounds all three calls on the compiled route', () => {
            const tracks = [vocals, drums, bassDi];
            const result = bridgeCompiledGainList(prompt, tracks, projectContext, (track) => ({
                gain: gains[track.id] ?? 0,
            }));

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual(tracks.map((track) => gainAction(track.id, { gain: gains[track.id] ?? 0 })));
        });
    });

    describe.each([
        {
            prompt: 'set the volume to 75% on Vocals and 1000% on Drums',
            tracks: [vocals, drums],
            gains: [0.75, 10],
        },
        {
            prompt: 'set the volume to 200% on Vocals and 60% on Drums',
            tracks: [vocals, drums],
            gains: [2, 0.6],
        },
        {
            prompt: 'set the volume to 75% on Vocals, 1000% on Drums, 50% on Keys',
            tracks: [vocals, drums, keys],
            gains: [0.75, 10, 0.5],
        },
    ])('a figure past the fader range in "$prompt"', ({ prompt, tracks, gains }) => {
        it('refuses every call on the direct route', () => {
            const result = bridge(
                tracks.map((track, index) => gainCall(track.id, { gain: gains[index] ?? 0 })),
                prompt
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(tracks.length));
        });

        it('grounds no action on the compiled route', () => {
            const result = bridgeCompiledGainList(prompt, tracks, projectContext, (track) => ({
                gain: gains[tracks.indexOf(track)] ?? 0,
            }));

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(tracks.length));
        });
    });

    it('refuses every call when one call carries a key the track gain validator refuses', () => {
        const result = bridge(
            [
                gainCall(vocals.id, { gain: 0.75 }),
                {
                    name: 'setTrackGain',
                    arguments: { trackId: drums.id, gain: 0.6, automationRecordingPolicy: 'suppressed' },
                },
            ],
            twoMemberPrompt
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(2));
    });

    describe.each([
        { prompt: 'turn Vocals down 30% and 60% on Drums', gains: [0.3, 0.6] },
        { prompt: 'increase the volume 30% on Vocals and 60% on Drums', gains: [0.3, 0.6] },
        { prompt: 'set the volume to at least 75% on Vocals and 60% on Drums', gains: [0.75, 0.6] },
        { prompt: 'set the clip volume to 30% on Vocals and 60% on Drums', gains: [0.3, 0.6] },
        { prompt: 'set the volume to 30% on Vocals when it plays, 60% on Drums', gains: [0.3, 0.6] },
        { prompt: 'set the volume to 70 to 80% on Vocals and 60% on Drums', gains: [0.8, 0.6] },
        { prompt: 'set Vocals volume to 75% when it plays, 60% on Drums', gains: [0.75, 0.6] },
        { prompt: 'set Vocals volume to 75% at most, 60% on Drums', gains: [0.75, 0.6] },
    ])('a head that is no plain level statement in "$prompt"', ({ prompt, gains }) => {
        it('takes main reading and refuses both calls', () => {
            const result = bridge(
                [gainCall(vocals.id, { gain: gains[0] ?? 0 }), gainCall(drums.id, { gain: gains[1] ?? 0 })],
                prompt
            );

            // Main refuses both calls as ungrounded: the head is no plain level statement, so no list is read.
            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
                { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            ]);
        });
    });

    it.each([
        { prompt: 'set the volume to 75% on Vocals and 60% on Drums' },
        { prompt: 'please set the volume to 75% for the Vocals track, 60% for Drums' },
        { prompt: 'set Vocals volume to 75%, 60% on Drums' },
    ])('still grounds each track at its own figure behind the plain head in "$prompt"', ({ prompt }) => {
        const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 }), gainAction(drums.id, { gain: 0.6 })]);
    });

    it('refuses every call when a pure list is answered in decibels', () => {
        const result = bridge(
            [gainCall(vocals.id, { gainDb: -2.5 }), gainCall(drums.id, { gainDb: -4.4 })],
            twoMemberPrompt
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual(gainRejectionsOf(2));
    });

    describe('the calls that answer a pure list', () => {
        const vocalsCall = gainCall(vocals.id, { gain: 0.75 });
        const drumsCall = gainCall(drums.id, { gain: 0.6 });
        const bothActions = [gainAction(vocals.id, { gain: 0.75 }), gainAction(drums.id, { gain: 0.6 })];

        it('refuses every call when a stray Keys call joins the list', () => {
            const result = bridge([vocalsCall, drumsCall, gainCall(keys.id, { gain: 0.5 })], twoMemberPrompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(3));
        });

        it('refuses every call on the compiled route when a stray Keys call joins the list', () => {
            const result = bridgeCompiledGainList(twoMemberPrompt, [vocals, drums, keys], projectContext, (track) => ({
                gain: { [vocals.id]: 0.75, [drums.id]: 0.6 }[track.id] ?? 0.5,
            }));

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(3));
        });

        it('refuses every call when the Drums call is repeated', () => {
            const result = bridge([vocalsCall, drumsCall, drumsCall], twoMemberPrompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(3));
        });

        it('grounds calls that arrive in the reverse of the prompt order', () => {
            // Admission is keyed by track, so call order is free; main refuses this order.
            const result = bridge([drumsCall, vocalsCall], twoMemberPrompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(drums.id, { gain: 0.6 }),
                gainAction(vocals.id, { gain: 0.75 }),
            ]);
        });

        it('grounds the reverse order on the compiled route', () => {
            const result = bridgeCompiledGainList(twoMemberPrompt, [drums, vocals], projectContext, (track) => ({
                gain: track.id === vocals.id ? 0.75 : 0.6,
            }));

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(drums.id, { gain: 0.6 }),
                gainAction(vocals.id, { gain: 0.75 }),
            ]);
        });

        it('refuses every call when a gain is off its figure', () => {
            const result = bridge([gainCall(vocals.id, { gain: 0.7 }), drumsCall], twoMemberPrompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it('refuses every call on the compiled route when a gain is off its figure', () => {
            const result = bridgeCompiledGainList(twoMemberPrompt, [vocals, drums], projectContext, (track) => ({
                gain: track.id === vocals.id ? 0.7 : 0.6,
            }));

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it('refuses a gain 2e-6 from its figure', () => {
            const result = bridge([gainCall(vocals.id, { gain: 0.750002 }), drumsCall], twoMemberPrompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it('admits a gain 5e-7 from its figure', () => {
            const result = bridge([gainCall(vocals.id, { gain: 0.7500005 }), drumsCall], twoMemberPrompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(vocals.id, { gain: 0.7500005 }),
                gainAction(drums.id, { gain: 0.6 }),
            ]);
        });

        it('refuses every call when a gain is a string', () => {
            const result = bridge(
                [{ name: 'setTrackGain', arguments: { trackId: vocals.id, gain: '0.75' } }, drumsCall],
                twoMemberPrompt
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it('refuses every call when a gain is NaN (the whole-list refusal after a value mismatch)', () => {
            const result = bridge([gainCall(vocals.id, { gain: Number.NaN }), drumsCall], twoMemberPrompt);

            // Admission lets NaN through; the value check refuses it and the whole list follows.
            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                gainRejection(0, 'Provider value gain does not match the user request'),
                gainRejection(1),
            ]);
        });

        it('refuses every call when a call targets a track outside the list', () => {
            const result = bridge([vocalsCall, gainCall('track-ghost', { gain: 0.6 })], twoMemberPrompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it.each([
            { figure: '7.5%', gain: 0.075 },
            { figure: '.5%', gain: 0.005 },
            { figure: '0%', gain: 0 },
            { figure: '199%', gain: 1.99 },
            { figure: '199.5%', gain: 1.995 },
        ])('grounds $figure at gain $gain', ({ figure, gain }) => {
            const result = bridge(
                [gainCall(vocals.id, { gain }), drumsCall],
                `set the volume to ${figure} on Vocals and 60% on Drums`
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([gainAction(vocals.id, { gain }), gainAction(drums.id, { gain: 0.6 })]);
        });

        it('grounds 199% on the compiled route', () => {
            const result = bridgeCompiledGainList(
                'set the volume to 199% on Vocals and 60% on Drums',
                [vocals, drums],
                projectContext,
                (track) => ({ gain: track.id === vocals.id ? 1.99 : 0.6 })
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(vocals.id, { gain: 1.99 }),
                gainAction(drums.id, { gain: 0.6 }),
            ]);
        });

        it.each([
            { figure: '199.6%', gain: 1.996 },
            { figure: '200%', gain: 2 },
        ])('refuses the whole list at $figure, past the fader ceiling', ({ figure, gain }) => {
            const result = bridge(
                [gainCall(vocals.id, { gain }), drumsCall],
                `set the volume to ${figure} on Vocals and 60% on Drums`
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it('refuses every call when the first call carries an extra key', () => {
            const result = bridge(
                [
                    {
                        name: 'setTrackGain',
                        arguments: { trackId: vocals.id, gain: 0.75, automationRecordingPolicy: 'suppressed' },
                    },
                    drumsCall,
                ],
                twoMemberPrompt
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it('refuses every call when the master heads the list', () => {
            const result = bridge(
                [gainCall(master.id, { gain: 0.75 }), drumsCall],
                'set the volume to 75% on the master and 60% on Drums'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        it('refuses every call when the master is a middle member', () => {
            const result = bridge(
                [vocalsCall, gainCall(master.id, { gain: 0.9 }), drumsCall],
                'set the volume to 75% on Vocals, 90% on the master, 60% on Drums'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(3));
        });

        describe('a VCA group among the members', () => {
            const vcaPrompt = 'set the volume to 75% on Vocals and 60% on Strings';

            // Parity guard for a known silent drop tracked in #8687; update it when #8687 lands.
            it("matches main's partial grounding of a VCA member (#8687)", () => {
                const result = bridge([vocalsCall], vcaPrompt, projectWithStringsGroup);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
            });

            it('refuses only the group gain call', () => {
                const result = bridge(
                    [vocalsCall, { name: 'setVcaGain', arguments: { vcaGroupId: 'vca-strings', gain: 0.6 } }],
                    vcaPrompt,
                    projectWithStringsGroup
                );

                expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
                expect(result.rejections).toEqual([{ index: 1, name: 'setVcaGain', reason: NOT_GROUNDED }]);
            });
        });

        it.each([
            'turn up the volume by 10% on Vocals, 60% on Drums',
            'set the volume to at most 75% on Vocals, 60% on Drums',
            'set the volume from 50% to 75% on Vocals, 60% on Drums',
            'raise the volume 10% on Vocals, 60% on Drums',
            'decrease the volume 10% on Vocals, 60% on Drums',
        ])('takes main reading behind the qualified head in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.1 }), drumsCall], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual(gainRejectionsOf(2));
        });

        describe('a list that is no pure percent list takes main reading', () => {
            const VALUE_MISMATCH = 'Provider value gain does not match the user request';
            const valueMismatch = (index: number) => gainRejection(index, VALUE_MISMATCH);

            describe.each([
                {
                    label: 'a figure handed to its track by "to"',
                    prompt: 'set the volume to 75% to Vocals and 60% on Drums',
                    gains: [0.75, 0.6],
                },
                {
                    label: 'a trailing condition after the last member',
                    prompt: 'set the volume to 75% on Vocals, 60% on Drums when it plays',
                    gains: [0.75, 0.6],
                },
            ])('$label in "$prompt"', ({ prompt, gains }) => {
                it('refuses both calls on the direct route', () => {
                    const result = bridge(
                        [gainCall(vocals.id, { gain: gains[0] ?? 0 }), gainCall(drums.id, { gain: gains[1] ?? 0 })],
                        prompt
                    );

                    expect(result.actions).toEqual([]);
                    expect(result.rejections).toEqual(gainRejectionsOf(2));
                });

                // Parity guard for a known defect tracked in #8688; update it when #8688 lands.
                it("matches main's partial compiled grounding (#8688)", () => {
                    const result = bridgeCompiledGainList(prompt, [vocals, drums], projectContext, (track) => ({
                        gain: (track.id === vocals.id ? gains[0] : gains[1]) ?? 0,
                    }));

                    expect(result.actions).toEqual([gainAction(vocals.id, { gain: gains[0] ?? 0 })]);
                    expect(result.rejections).toEqual([valueMismatch(1)]);
                });
            });

            describe.each([
                { prompt: 'set the volume by 10% on Vocals, 60% on Drums', gains: [0.1, 0.6], change: '10%' },
                { prompt: 'turn Vocals down 30%, 60% on Drums', gains: [0.3, 0.6], change: '30%' },
                { prompt: 'lower the volume by 5% on Vocals, 60% on Drums', gains: [0.05, 0.6], change: '5%' },
            ])('a relative head in "$prompt"', ({ prompt, gains, change }) => {
                const relativeRefusal = `Provider value gain cannot read "${change}" as a level, because the request states it as a change and a percent change names no single level: ask for a target such as "to 60%" or a change in decibels such as "down 1 dB"`;

                it('refuses both calls on the direct route', () => {
                    const result = bridge(
                        [gainCall(vocals.id, { gain: gains[0] ?? 0 }), gainCall(drums.id, { gain: gains[1] ?? 0 })],
                        prompt
                    );

                    expect(result.actions).toEqual([]);
                    expect(result.rejections).toEqual(gainRejectionsOf(2));
                });

                it('refuses both calls on the compiled route', () => {
                    const result = bridgeCompiledGainList(prompt, [vocals, drums], projectContext, (track) => ({
                        gain: (track.id === vocals.id ? gains[0] : gains[1]) ?? 0,
                    }));

                    expect(result.actions).toEqual([]);
                    expect(result.rejections).toEqual([
                        gainRejection(0, relativeRefusal),
                        gainRejection(1, relativeRefusal),
                    ]);
                });
            });

            describe.each([
                'set the volume to 75% on Vocals, down 5% on Drums',
                'set the volume to 75% on Vocals, 5% lower on Drums',
            ])('a relative member in "%s"', (prompt) => {
                it('refuses both calls on the direct route', () => {
                    const result = bridge([vocalsCall, gainCall(drums.id, { gain: 0.05 })], prompt);

                    expect(result.actions).toEqual([]);
                    expect(result.rejections).toEqual(gainRejectionsOf(2));
                });

                // Parity guard for a known defect tracked in #8688; update it when #8688 lands.
                it('grounds only the absolute head on the compiled route (#8688)', () => {
                    const result = bridgeCompiledGainList(prompt, [vocals, drums], projectContext, (track) => ({
                        gain: track.id === vocals.id ? 0.75 : 0.05,
                    }));

                    expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
                    expect(result.rejections).toEqual([valueMismatch(1)]);
                });
            });

            const repeatedPrompt = 'set the volume to 75% on Vocals, 60% on Vocals';

            it('refuses the Vocals call that carries the second figure when a track is named twice', () => {
                const result = bridge([gainCall(vocals.id, { gain: 0.6 })], repeatedPrompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([valueMismatch(0)]);
            });

            it('refuses the compiled Vocals call that carries the second figure when a track is named twice', () => {
                const result = bridgeCompiledGainList(repeatedPrompt, [vocals], projectContext, () => ({ gain: 0.6 }));

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([valueMismatch(0)]);
            });
        });

        it('keeps the grounded pair as the reference for the actions above', () => {
            const result = bridge([vocalsCall, drumsCall], twoMemberPrompt);

            expect(result.actions).toEqual(bothActions);
        });
    });
});
