import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { type ProjectContext } from '../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../agentReference/bridgeGroundedLlmToolCalls';
import { getApplicationProtectedObjects } from '../agentReference/getApplicationProtectedObjects';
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

/** The gain value every compiled item states unless a row names its own: a 3 dB cut. */
const defaultGainValue = (): Record<string, number> => ({ deltaDb: -3 });

function compileGainList(
    prompt: string,
    tracks: ProjectTrack[],
    context: ProjectContext = projectContext,
    valueFor: (track: ProjectTrack) => Record<string, number> = defaultGainValue
) {
    return compileTrackItemList({ name: 'setTrackGain', prompt, tracks, context, valueFor });
}

function compileTrackItemList(input: {
    name: string;
    prompt: string;
    tracks: ProjectTrack[];
    context: ProjectContext;
    valueFor: (track: ProjectTrack) => Record<string, number>;
}) {
    const { name, prompt, tracks, context, valueFor } = input;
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
                            name,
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

/** Bridges a compiled list of pan items, one value per track, as the compiled route sees it. */
function bridgeCompiledPanList(
    prompt: string,
    tracks: ProjectTrack[],
    valueFor: (track: ProjectTrack) => Record<string, number>
) {
    const compilerEvidence = compileTrackItemList({
        name: 'setTrackPan',
        prompt,
        tracks,
        context: projectContext,
        valueFor,
    });
    return bridgeGroundedLlmToolCalls({
        calls: compilerEvidence.commands,
        compilerEvidence,
        context: projectContext,
        projectRevision: 'revision-coordinated-level',
        prompt,
    });
}

function groundGainList(
    prompt: string,
    tracks: ProjectTrack[],
    context: ProjectContext = projectContext,
    compiled = false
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
        'set the volume on the Vocals track to 75% and Drums to 60%',
        'set the volume of the Vocals track to 75% and Drums to 60%',
        'set volume on Vocals to 75% and Drums to 60%',
        "set Vocals' volume to 75%, Drums to 60%",
        "set Vocals's volume to 75%, Drums to 60%",
        'set Vocals’ volume to 75%, Drums to 60%',
        'set Vocals’s volume to 75%, Drums to 60%',
        'set the volume to 75% for Vocals, Drums to 60%',
        'set the volume to 75% on the Vocals track, Drums to 60%',
        'set the volume to 75% on Vocals track, Drums to 60%',
    ])('refuses a Drums call carrying the figure "%s" gives Vocals', (prompt) => {
        const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.75 })], prompt);

        expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
        expect(result.rejections).toEqual([
            { index: 1, name: 'setTrackGain', reason: 'Provider value gain does not match the user request' },
        ]);
    });

    it('grounds Vocals and refuses a Drums call carrying the Vocals figure for "60% on Drums"', () => {
        const result = bridge(
            [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.75 })],
            'set the volume to 75% on Vocals, 60% on Drums'
        );

        expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
        expect(result.rejections).toEqual([
            { index: 1, name: 'setTrackGain', reason: 'Provider value gain does not match the user request' },
        ]);
    });

    it.each(['set the volume to 75% on Vocals, Drums 60%', 'set Vocals volume to 75%, Drums 60%'])(
        'grounds neither call of "%s", which gives Drums no "to" or "at"',
        (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
                { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            ]);
        }
    );

    describe('a level stated for each of two tracks in its own clause', () => {
        const gainMismatch = (index: number) => ({
            index,
            name: 'setTrackGain',
            reason: 'Provider value gain does not match the user request',
        });
        const ungrounded = (index: number) => ({
            index,
            name: 'setTrackGain',
            reason: 'Provider action is not grounded in the user request',
        });

        it.each([
            'set the volume to 75% on Vocals and 60% on Drums',
            'set the volume to 75% on Vocals, 60% on Drums',
            'set the volume to 75% on Vocals, 60% on the Drums',
        ])('grounds each track its own percent figure for "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(vocals.id, { gain: 0.75 }),
                gainAction(drums.id, { gain: 0.6 }),
            ]);
        });

        it.each(['set the volume to 75% on Vocals, 60% on Drums', 'set the volume to 75% on Vocals and 60% on Drums'])(
            'refuses the call carrying the other track\'s percent figure for "%s"',
            (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.6 }), gainCall(drums.id, { gain: 0.75 })], prompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([gainMismatch(0), gainMismatch(1)]);
            }
        );

        it.each(['set the volume to 75% on Vocals, 60% on Drums', 'set the volume to 75% on Vocals and 60% on Drums'])(
            'does not ground the Drums level the Vocals-only call leaves out for "%s"',
            (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

                expect(result.actions).toEqual([]);
            }
        );

        it.each(['set the volume to 75% on Vocals, Drums to 60%', 'set Vocals volume to 75%, Drums to 60%'])(
            'keeps grounding the track-first percent continuation "%s"',
            (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            }
        );

        describe('a percent continuation after a relative percent head', () => {
            it.each([
                ['raise Vocals by 5%, 60% on Drums', 0.05, 0.6],
                ['turn the Vocals up by 10%, 20% on Drums', 0.1, 0.2],
                ['raise Vocals by 5%, Drums to 60%', 0.05, 0.6],
            ])('grounds no absolute Drums level for "%s"', (prompt, headFigure, drumsFigure) => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: headFigure }), gainCall(drums.id, { gain: drumsFigure })],
                    prompt
                );

                expect(result.actions).not.toContainEqual(gainAction(drums.id, { gain: drumsFigure }));
                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });
        });

        describe('a percent continuation after a relative percent head on lowered faders', () => {
            const quietVocals = createTrack({ id: vocals.id, name: 'Vocals' });
            const quietDrums = createTrack({ id: drums.id, name: 'Drums' });
            const quietProject: ProjectContext = {
                ...projectContext,
                tracks: [
                    { ...quietDrums, gain: 0.4 },
                    bass,
                    bassDi,
                    keys,
                    { ...quietVocals, gain: 0.4 },
                    drumBus,
                    master,
                ],
            };

            it.each([
                ['lower Vocals by 5%, 20% on Drums', 0.05, 0.2],
                ['lower Vocals by 5%, Drums to 20%', 0.05, 0.2],
            ])('grounds no absolute Drums level for "%s"', (prompt, headFigure, drumsFigure) => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: headFigure }), gainCall(drums.id, { gain: drumsFigure })],
                    prompt
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            it.each([
                ['raise Vocals by 5%, 60% on Drums', 0.05, 0.6],
                ['raise Vocals by 5%, Drums to 60%', 0.05, 0.6],
            ])(
                'grounds no absolute Drums level for "%s" with both faders at 0.4',
                (prompt, headFigure, drumsFigure) => {
                    const result = bridge(
                        [gainCall(vocals.id, { gain: headFigure }), gainCall(drums.id, { gain: drumsFigure })],
                        prompt,
                        quietProject
                    );

                    expect(result.actions).not.toContainEqual(gainAction(drums.id, { gain: drumsFigure }));
                    expect(result.actions).toEqual([]);
                    expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
                }
            );
        });

        describe('a percent continuation after a clause that levels another fader', () => {
            it.each([
                'set Vocals volume to 75%, lower the send to 30% and 60% on Drums',
                'set Vocals volume to 75%, lower the send to 30%, Drums to 60%',
            ])('does not continue the Vocals level over the send clause in "%s"', (prompt) => {
                const drumsCall = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    prompt
                );
                const sendFigureCall = bridge(
                    [gainCall(vocals.id, { gain: 0.3 }), gainCall(drums.id, { gain: 0.6 })],
                    prompt
                );

                expect(drumsCall.actions).toEqual([]);
                expect(drumsCall.rejections).toEqual([ungrounded(0), ungrounded(1)]);
                expect(sendFigureCall.actions).toEqual([]);
                expect(sendFigureCall.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            it('clears the send skip when a new scope opens in the same sentence', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'lower the send to 30%, set the volume to 75% on Vocals and 60% on Drums'
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            it('does not ground a Drums level written without "on"', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'set the volume to 75% on Vocals and 60% Drums'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            it('grounds no 0.6 level on a name that is no track', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'set the volume to 75% on Vocals and 60% on Strings',
                    projectWithStringsGroup
                );

                expect(result.actions).not.toContainEqual(gainAction(drums.id, { gain: 0.6 }));
                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });
        });

        describe('a percent level stated twice for one track', () => {
            it.each([
                'set the volume to 75% on Vocals and 60% on Vocals',
                'set the volume to 75% on Vocals, 60% on Drums and 50% on Vocals',
            ])('grounds no Vocals call for "%s"', (prompt) => {
                for (const gain of [0.75, 0.6, 0.5]) {
                    const result = bridge([gainCall(vocals.id, { gain })], prompt);

                    expect(result.actions).toEqual([]);
                    expect(result.rejections).toEqual([ungrounded(0)]);
                }
            });
        });

        describe('a percent level list naming one track in two clauses', () => {
            it.each([
                ['set the volume to 75% on Vocals and 60% on Vocals', [0.75, 0.75]],
                ['set the volume to 75% on Vocals and 60% on Vocals', [0.75, 0.6]],
            ])('grounds neither Vocals call for "%s" with levels %j', (prompt, gains) => {
                const result = bridge(
                    gains.map((gain) => gainCall(vocals.id, { gain })),
                    prompt
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([gainMismatch(0), gainMismatch(1)]);
            });

            // Drums is named once, so its own clause still binds its 60%; only the track named twice is refused.
            it('grounds neither Vocals call of a three-clause list naming Vocals twice, and Drums its own level', () => {
                const result = bridge(
                    [
                        gainCall(vocals.id, { gain: 0.75 }),
                        gainCall(drums.id, { gain: 0.6 }),
                        gainCall(vocals.id, { gain: 0.75 }),
                    ],
                    'set the volume to 75% on Vocals, 60% on Drums and 50% on Vocals'
                );

                expect(result.actions).toEqual([gainAction(drums.id, { gain: 0.6 })]);
                expect(result.rejections).toEqual([gainMismatch(0), gainMismatch(2)]);
            });

            // A rejected call refuses the whole plan, so the Drums call that grounds alone through the bridge is
            // never applied by itself: the batch carries a rejection and no commands.
            it('refuses the whole compiled-batch plan naming Vocals twice, so Drums is not applied alone', () => {
                const prompt = 'set the volume to 75% on Vocals, 60% on Drums and 50% on Vocals';
                const result = groundCompiledCommandBatch({
                    toolCalls: [
                        gainCall(vocals.id, { gain: 0.75 }),
                        gainCall(drums.id, { gain: 0.6 }),
                        gainCall(vocals.id, { gain: 0.5 }),
                    ],
                    compilerEvidence: undefined,
                    context: projectContext,
                    prompt,
                    projectRevision: 'revision-coordinated-level',
                    workflowCapabilityId: undefined,
                    selectedCompilations: [],
                    transformCommands: [],
                    transformTargetIds: [],
                    creativeAuthority: undefined,
                    providerProposal: null,
                });

                expect(result.status).toBe('rejected');
                expect(result).not.toHaveProperty('actions');
                expect(result).not.toHaveProperty('commands');
                expect(result).toEqual({
                    status: 'rejected',
                    rejectionReason: expect.stringContaining('Provider action rejected: setTrackGain:'),
                    rejectionEvidence: expect.objectContaining({
                        kind: 'constraint',
                        command: { index: 0, name: 'setTrackGain' },
                    }),
                });
            });

            it('grounds neither Vocals call of the track-first twin', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(vocals.id, { gain: 0.75 })],
                    'set Vocals volume to 75%, Vocals to 60%'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([gainMismatch(0), gainMismatch(1)]);
            });
        });

        describe('a percent continuation after a head that is not a closed absolute level', () => {
            const quietVocals = createTrack({ id: vocals.id, name: 'Vocals' });
            const quietDrums = createTrack({ id: drums.id, name: 'Drums' });
            const quietProject: ProjectContext = {
                ...projectContext,
                tracks: [
                    { ...quietDrums, gain: 0.4 },
                    bass,
                    bassDi,
                    keys,
                    { ...quietVocals, gain: 0.4 },
                    drumBus,
                    master,
                ],
            };

            it.each([
                ['lower the volume by 5% on Vocals and 60% on Drums', 0.05, 0.6],
                ['drop the volume 5% on Vocals, 20% on Drums', 0.05, 0.2],
                ['reduce Vocals by up to 5%, Drums to 60%', 0.05, 0.6],
            ])('grounds no Drums level for "%s"', (prompt, headFigure, drumsFigure) => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: headFigure }), gainCall(drums.id, { gain: drumsFigure })],
                    prompt
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            it('grounds no Drums level for a raised figure-first head on faders at 0.4', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.05 }), gainCall(drums.id, { gain: 0.6 })],
                    'turn the volume up 5% on Vocals, 60% on Drums',
                    quietProject
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });
        });

        describe('a percent level list that names one track twice beside a decibel clause', () => {
            it('grounds neither Vocals call of "set Vocals to 75%, Drums to -3 dB, Vocals to 60%"', () => {
                const result = bridge(
                    [
                        gainCall(vocals.id, { gain: 0.75 }),
                        gainCall(drums.id, { gainDb: -3 }),
                        gainCall(vocals.id, { gain: 0.6 }),
                    ],
                    'set Vocals to 75%, Drums to -3 dB, Vocals to 60%'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1), ungrounded(2)]);
            });

            it.each([0.75, 0.6])('grounds no lone Vocals call at %s for the same prompt', (gain) => {
                const result = bridge(
                    [gainCall(vocals.id, { gain })],
                    'set Vocals to 75%, Drums to -3 dB, Vocals to 60%'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0)]);
            });
        });

        describe('a percent continuation after a closed absolute head', () => {
            const band = createTrack({ id: 'track-band', name: 'Band' });
            const projectWithBand: ProjectContext = { ...projectContext, tracks: [...projectContext.tracks, band] };

            it('keeps the whole name of a head track that ends in "and"', () => {
                const result = bridge(
                    [gainCall(band.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'set the volume to 75% on Band, 60% on Drums',
                    projectWithBand
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(band.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            it.each([
                'please set Vocals volume to 75%, Drums to 60%',
                'please set the volume to 75% on Vocals, 60% on Drums',
                'set Vocals volume at 75%, Drums at 60%',
                'set the volume at 75% on Vocals, 60% on Drums',
            ])('grounds each track its own figure for the absolute head "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            // A direction word in the head makes its figure a distance or a direction, never a level another
            // track can share. The faders sit where both calls move the way the head states. Each row fails
            // when every direction list is removed from the reader; removing one list alone leaves "lower"
            // and "turn down" refused, because both also sit in another list.
            it.each([
                ['lower the volume to 75% on Vocals, 60% on Drums', 0.8],
                ['turn down the volume to 75% on Vocals, 60% on Drums', 0.8],
                ['turn Vocals down to 75%, Drums to 60%', 0.8],
                ['raise the volume to 75% on Vocals, 60% on Drums', 0.4],
            ])('refuses a continuation after the direction head "%s"', (prompt, faderGain) => {
                const faderProject: ProjectContext = {
                    ...projectContext,
                    tracks: projectContext.tracks.map((track) =>
                        track.id === vocals.id || track.id === drums.id ? { ...track, gain: faderGain } : track
                    ),
                };
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    prompt,
                    faderProject
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // Each of these fails one test of the head reader: a head with two figures, a figure that follows
            // no "to" or "at", and a continuation with a word before its figure.
            it.each([
                'set Vocals volume to 50% 75%, Drums to 60%',
                'set the volume to 50% to 75% on Vocals, 60% on Drums',
                'set Vocals volume roughly 75%, Drums to 60%',
                'set the volume to 75% on Vocals, also 60% on Drums',
            ])('refuses a continuation after "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // A head that states an effect's level ("the fx volume") levels no track fader for another track to
            // continue.
            it('refuses a Drums level after the effect head "set the fx volume to 75% on Vocals"', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'set the fx volume to 75% on Vocals, 60% on Drums'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // A figure with no "to" or "at" before it may state an amount to move the level by, whatever verb
            // opens the head, so no other track continues it.
            it.each([
                'make sure to change the volume 5% on Vocals, 60% on Drums',
                'make sure to bump the volume 5% on Vocals, 60% on Drums',
                'make sure to adjust the volume 5% on Vocals, 60% on Drums',
                'make sure to change Vocals volume 5%, Drums to 60%',
                'set the volume 5% on Vocals, 60% on Drums',
            ])('refuses a continuation after the head "%s"', (prompt) => {
                const faderProject: ProjectContext = {
                    ...projectContext,
                    tracks: projectContext.tracks.map((track) =>
                        track.id === vocals.id || track.id === drums.id ? { ...track, gain: 0.5 } : track
                    ),
                };
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.05 }), gainCall(drums.id, { gain: 0.6 })],
                    prompt,
                    faderProject
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // Only a level noun or a track directly before "to" or "at" makes the figure a level: any other word
            // ("increase", "ceiling", "close", "next") or a figure there may state an amount, a limit or a place.
            it.each([
                'set Vocals volume increase to 75%, Drums to 60%',
                'set Vocals volume reduction to 75%, Drums to 60%',
                'set Vocals volume threshold to 75%, Drums to 60%',
                'set the volume increase to 75% on Vocals, 60% on Drums',
                'set the volume ceiling to 75% on Vocals, 60% on Drums',
                'set Vocals volume close to 75%, Drums to 60%',
                'set the volume next to 75% on Vocals, 60% on Drums',
                'set Vocals volume to 5 at 75%, Drums to 60%',
            ])('refuses a continuation after the head "%s"', (prompt) => {
                const faderProject: ProjectContext = {
                    ...projectContext,
                    tracks: projectContext.tracks.map((track) =>
                        track.id === vocals.id || track.id === drums.id ? { ...track, gain: 0.5 } : track
                    ),
                };
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    prompt,
                    faderProject
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // A level noun states the track's fader only directly after "the" or its track: another word before
            // it ("input", "trim", "EQ", "monitor") names a different control, so no other track continues it.
            it.each([
                'set the input gain to 75% on Vocals, 60% on Drums',
                'set Vocals input gain to 75%, Drums to 60%',
                'set the trim gain to 75% on Vocals, 60% on Drums',
                'set the EQ gain to 75% on Vocals, 60% on Drums',
                'set the plugin gain to 75% on Vocals, 60% on Drums',
                'set the makeup gain to 75% on Vocals, 60% on Drums',
                'set the monitor volume to 75% on Vocals, 60% on Drums',
                'set the volume knob on Vocals to 75%, Drums to 60%',
                'set input volume on Vocals to 75%, Drums to 60%',
                'set fx volume on Vocals to 75%, Drums to 60%',
                // A track kind noun with no level noun before it names the track, not its fader.
                'set the Vocals track to 75%, Drums to 60%',
                // Two figures: the head states a range, not one level.
                'change Vocals volume from 50% to 75%, Drums to 60%',
                // "75% of Vocals" can mean a proportion of Vocals' level, and a qualified head ("in the mix")
                // may state a level of something other than the fader.
                'set the volume to 75% of Vocals, Drums to 60%',
                'set Vocals volume to 75% in the mix, Drums to 60%',
                'set Vocals volume in the mix to 75%, Drums to 60%',
            ])('refuses a continuation after the head "%s"', (prompt) => {
                const faderProject: ProjectContext = {
                    ...projectContext,
                    tracks: projectContext.tracks.map((track) =>
                        track.id === vocals.id || track.id === drums.id ? { ...track, gain: 0.5 } : track
                    ),
                };
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    prompt,
                    faderProject
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // A head whose "on" names a group levels no track, so "60% on Drums" continues nothing.
            it('refuses a Drums level after the head "set the volume to 75% on Strings" that names a group', () => {
                const result = bridge(
                    [gainCall(drums.id, { gain: 0.6 })],
                    'set the volume to 75% on Strings, 60% on Drums',
                    projectWithStringsGroup
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0)]);
            });

            it.each([
                'set Vocals volume to 75% and Drums to 60%, Bass to 50%',
                'set the volume to 75% on Vocals and 60% on Drums, 50% on Bass',
            ])('grounds three tracks each its own figure after the head "%s"', (prompt) => {
                const result = bridge(
                    [
                        gainCall(vocals.id, { gain: 0.75 }),
                        gainCall(drums.id, { gain: 0.6 }),
                        gainCall(bass.id, { gain: 0.5 }),
                    ],
                    prompt
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                    gainAction(bass.id, { gain: 0.5 }),
                ]);
            });

            // A track-first head ends at its figure: a word after it ("of Drums", "like Drums") makes the figure
            // relative to another track, so it is no level another track can share.
            it.each([
                'set Vocals volume to 75% of Drums, Drums to 60%',
                'set Vocals volume to 75% like Drums, Drums to 60%',
                'set Vocals volume to 75% relative to Drums, Drums to 60%',
                'set Vocals volume to 75% matching Drums, Drums to 60%',
                'set Vocals volume to 75% of Drums, then Drums to 60%',
            ])('refuses a continuation after the track-first head that goes on past its figure "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            it('refuses a continuation after the relative head "turn Vocals up to 75%"', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'turn Vocals up to 75%, Drums to 60%'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // A head is absolute unless it holds a relative marker, so every verb and level noun a request
            // words a stated level with reads, in both shapes.
            it.each([
                'set Vocals volume to 75%, Drums to 60%',
                'set Vocals gain to 75%, Drums to 60%',
                'make Vocals volume to 75%, Drums to 60%',
                'make Vocals gain to 75%, Drums to 60%',
                'set the volume to 75% on Vocals, 60% on Drums',
                'set the gain to 75% on Vocals, 60% on Drums',
                'make the volume to 75% on Vocals, 60% on Drums',
                'make the gain to 75% on Vocals, 60% on Drums',
                'set the volume of Vocals to 75%, Drums to 60%',
                'set the volume of Vocals to 75% and Drums to 60%',
                'set the Vocals track volume to 75%, Drums to 60%',
                'set the volume on Vocals to 75%, Drums to 60%',
                'change Vocals volume to 75%, Drums to 60%',
                'adjust Vocals volume to 75%, Drums to 60%',
                'Vocals volume to 75%, Drums to 60%',
                'can you set Vocals volume to 75%, Drums to 60%',
                'set the volume on the Vocals track to 75% and Drums to 60%',
                'set the volume of the Vocals track to 75% and Drums to 60%',
                'set volume on Vocals to 75% and Drums to 60%',
                "set Vocals' volume to 75%, Drums to 60%",
                "set Vocals's volume to 75%, Drums to 60%",
                'set Vocals’ volume to 75%, Drums to 60%',
                'set Vocals’s volume to 75%, Drums to 60%',
                'set the volume to 75% for Vocals, Drums to 60%',
                'set the volume to 75% on the Vocals track, Drums to 60%',
                'set the volume to 75% on Vocals track, Drums to 60%',
                // A track directly before "to" with the level noun ahead of it, and no "of" or "on" between.
                'set volume Vocals to 75%, Drums to 60%',
                'set the volume Vocals to 75%, Drums to 60%',
                'set volume for Vocals to 75%, Drums to 60%',
            ])('reads "%s" as an absolute head', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            // A figure with no "to" or "at" may be a change by an amount, so no other track continues it.
            it('refuses a continuation after "make Vocals volume 75%"', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'make Vocals volume 75%, Drums to 60%'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });
        });

        describe('a percent level list written with a space before the percent sign', () => {
            const prompts = [
                'set the volume to 75 % on Vocals, 60 % on Drums',
                'set Vocals volume to 75 %, Drums to 60 %',
            ];

            it.each(prompts)('grounds each track its own figure for "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            it.each([
                ...prompts,
                'set the volume to 75% on Vocals, 60% on Drums',
                'set Vocals volume to 75%, Drums to 60%',
            ])('grounds no Vocals-only call that leaves the Drums level out for "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0)]);
            });
        });

        describe('a figure-first percent list whose members use for or a track kind noun', () => {
            const prompts = [
                'set the volume to 75% for Vocals, 60% for Drums',
                'set the volume to 75% on Vocals, 60% for Drums',
                'set the volume to 75% on Vocals, 60% on Drums track',
                'set the volume to 75% for Vocals, 60% for Drums track',
            ];

            it.each(prompts)('grounds each track its own figure for "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            it.each(prompts)('refuses the swapped pairing for "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.6 }), gainCall(drums.id, { gain: 0.75 })], prompt);
                const mismatch = (index: number) => ({
                    index,
                    name: 'setTrackGain',
                    reason: 'Provider value gain does not match the user request',
                });

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([mismatch(0), mismatch(1)]);
            });

            it.each(prompts)('grounds no Vocals-only call that leaves the Drums level out for "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0)]);
            });

            // "60% of Drums" can mean a proportion of Drums' level, so it continues nothing.
            it('reads no Drums level from "60% of Drums"', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'set the volume to 75% on Vocals, 60% of Drums'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });
        });

        describe('a percent level list that ends in a bare track name', () => {
            // "60% on Drums and Vocals" could be read as Vocals at 60%, so the level is ambiguous: refuse.
            it.each([
                'set the volume to 75% on Vocals, 60% on Drums and Vocals',
                'set the volume to 75% on Vocals, 60% on Drums, Vocals',
                'set Vocals volume to 75%, Drums to 60% and Vocals',
                // The same bare name with a lead or closing word around it is as ambiguous.
                'set the volume to 75% on Vocals, 60% on Drums and the Bass track',
                'set the volume to 75% on Vocals, 60% on Drums and Bass track',
                'set the volume to 75% on Vocals, 60% on Drums and also Bass',
                'set the volume to 75% on Vocals, 60% on Drums, Bass too',
                'set the volume to 75% on Vocals, 60% on Drums, Bass as well',
            ])('grounds neither call for "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            // Any unread clause after the list that names a track may state that track's level, so no list
            // grounds beside it, whatever words the clause holds.
            it.each([
                'set the volume to 75% on Vocals, 60% on Drums and Bass please',
                'set Vocals volume to 75%, Drums to 60% and Bass please',
                'set the volume to 75% on Vocals, 60% on Drums and Bass either',
                'set the volume to 75% on Vocals, 60% on Drums and Bass respectively',
                'set the volume to 75% on Vocals, 60% on Drums and Bass!',
                'set the volume to 75% on Vocals, 60% on Drums and Bass tracks',
                'set the volume to 75% on Vocals, 60% on Drums, Bass please',
                'set the volume to 75% on Vocals, 60% on Drums and Vocals please',
                'set the volume to 75% on Vocals, 60% on Drums, Bass 50%',
                'set the volume to 75% on Vocals, 60% on Drums, 50% Bass',
                'set the volume to 75% on Vocals, 60% on Drums, Bass to half',
                'set the volume to 75% on Vocals, 60% on Drums, Bass to 0.5',
                'set the volume to 75% on Vocals, 60% on Drums, -3 dB on Bass',
                'set the volume to 75% on Vocals, 60% on Drums, Bass reverb to 50%',
                'set the volume to 75% on Vocals, 60% on Drums, 50% on Bass too',
                // Nor does a clause that states a level for something that is no one track.
                'set the volume to 75% on Vocals, 60% on Drums, 50% on the guitars',
                'set the volume to 75% on Vocals, 60% on Drums, 50% on the rest',
                'set the volume to 75% on Vocals, 60% on Drums, everything else to 50%',
                'set the volume to 75% on Vocals, 60% on Drums, 50% on the last track',
                'set the volume to 75% on Vocals, 60% on Drums, -3 dB on the guitars',
                'set the volume to 75% on Vocals, 60% on Drums, the rest to max',
                'set the volume to 75% on Vocals, 60% on Drums; 50% on the guitars',
                // An unread clause that states a figure after a clause with its own action is held to the list too.
                'set the volume to 75% on Vocals, 60% on Drums, mute Keys, 50% on the guitars',
                'set the volume to 75% on Vocals, 60% on Drums, mute Keys, 40% on Bass',
                'set the volume to 75% on Vocals, 60% on Drums, mute Keys, the rest to 50%',
            ])('grounds neither call beside the unread clause in "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            });

            it.each([
                'set the volume to 75% on Vocals, 60% on Drums and mute Bass',
                'set the volume to 75% on Vocals, 60% on Drums, please',
                'set Vocals volume to 75%, Drums to 60%, please',
            ])('still grounds each track its figure for "%s"', (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            // After a read percent list, an unread clause that states a figure refuses the list even after an
            // intervening action clause and even when another call in the batch targets a track the clause
            // names: the clause may state a level of its own, and refusing is safer than guessing. The other
            // calls in the batch are judged on their own, so only the gain calls are asserted here.
            const panBass = { name: 'setTrackPan', arguments: { trackId: bass.id, pan: -30 } };
            const panKeys = { name: 'setTrackPan', arguments: { trackId: keys.id, pan: 20 } };
            const muteKeys = { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } };
            it.each([
                [
                    'set the volume to 75% on Vocals, 60% on Drums, pan Bass 30% left, 50% volume on the guitars',
                    [panBass],
                ],
                ['set the volume to 75% on Vocals, 60% on Drums, pan Bass 30% left, -3 dB on Keys', [panBass]],
                ['set the volume to 75% on Vocals, 60% on Drums, pan Bass 30% left, 50% on Keys', [panBass]],
                [
                    'set the volume to 75% on Vocals, 60% on Drums, mute Keys, pan Bass 30% left, 50% on the guitars',
                    [muteKeys, panBass],
                ],
                [
                    'set the volume to 75% on Vocals, 60% on Drums, pan Bass 30% left, looks good, 50% on the guitars',
                    [panBass],
                ],
                [
                    'set the volume to 75% on Vocals, 60% on Drums, set tempo to 120, 50% on Bass',
                    [{ name: 'setTempo', arguments: { bpm: 120 } }],
                ],
                ['set the volume to 75% on Vocals, 60% on Drums, mute Keys, 50% on Keys', [muteKeys]],
                [
                    'set the volume to 75% on Vocals, 60% on Drums, mute Keys, pan Bass 30% left, 50% on Keys',
                    [muteKeys, panBass],
                ],
                // A deliberate tightening: a volume list followed by a pan list no longer grounds its gains.
                ['set Vocals volume to 75%, Drums to 60%, pan Bass 30% left, Keys 20% right', [panBass, panKeys]],
                ['set Vocals volume to 75%, Drums to 60% and pan Bass 30% left, Keys 20% right', [panBass, panKeys]],
            ])('refuses the gain calls beside a figure clause after another action in "%s"', (prompt, otherCalls) => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 }), ...otherCalls],
                    prompt
                );

                expect(result.rejections.filter((entry) => entry.name === 'setTrackGain')).toEqual([
                    ungrounded(0),
                    ungrounded(1),
                ]);
            });

            // The clause after a clause that opens its own action does not continue the list, so the list is
            // not withdrawn before it: only a clause directly after the list is held to it.
            it('keeps the list when a clause after a mute clause is unread courtesy', () => {
                const result = bridge(
                    [
                        gainCall(vocals.id, { gain: 0.75 }),
                        gainCall(drums.id, { gain: 0.6 }),
                        { name: 'muteTrack', arguments: { trackId: bass.id, muted: true } },
                    ],
                    'set Vocals volume to 75%, Drums to 60% and mute Bass, looks good'
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toHaveLength(3);
                expect(result.actions.slice(0, 2)).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });

            // The "named in several clauses" refusal is for percent lists: a decibel list that names Vocals twice
            // grounds its first two calls and refuses only the repeated write, as on main.
            it.each([
                [
                    'set Vocals volume to -6 dB, Drums to -3 dB, Vocals to -2 dB',
                    [{ gainDb: -6 }, { gainDb: -3 }, { gainDb: -2 }],
                ],
                [
                    'turn Vocals down 3 dB, Drums down 2 dB, Vocals down 1 dB',
                    [{ deltaDb: -3 }, { deltaDb: -2 }, { deltaDb: -1 }],
                ],
            ])('grounds the first two calls of the decibel list "%s"', (prompt, values) => {
                const result = bridge(
                    [gainCall(vocals.id, values[0]!), gainCall(drums.id, values[1]!), gainCall(vocals.id, values[2]!)],
                    prompt
                );

                expect(result.actions).toEqual([gainAction(vocals.id, values[0]!), gainAction(drums.id, values[1]!)]);
                expect(result.rejections).toEqual([
                    {
                        index: 2,
                        name: 'setTrackGain',
                        reason: 'Provider batch writes the same target field more than once',
                    },
                ]);
            });

            it('still grounds a Bass level a following clause states with its own action', () => {
                const result = bridge(
                    [
                        gainCall(vocals.id, { gain: 0.75 }),
                        gainCall(drums.id, { gain: 0.6 }),
                        gainCall(bass.id, { gain: 0.5 }),
                    ],
                    'set the volume to 75% on Vocals, 60% on Drums. Then set Bass volume to 50%'
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                    gainAction(bass.id, { gain: 0.5 }),
                ]);
            });

            // Only a percent list is withdrawn before an unread clause; a decibel list is read as on main,
            // so its two stated levels ground whatever follows.
            it.each([
                [
                    'set Vocals to -6 dB, Drums to -3 dB and Bass please',
                    { vocals: { gainDb: -6 }, drums: { gainDb: -3 } },
                ],
                [
                    'turn Vocals down 3 dB and Drums down 2 dB and Bass',
                    { vocals: { deltaDb: -3 }, drums: { deltaDb: -2 } },
                ],
            ])('leaves the decibel list "%s" grounded', (prompt, values) => {
                const result = bridge([gainCall(vocals.id, values.vocals), gainCall(drums.id, values.drums)], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, values.vocals),
                    gainAction(drums.id, values.drums),
                ]);
            });

            it('still grounds each track its figure when a courtesy tail ends the list', () => {
                const result = bridge(
                    [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                    'set the volume to 75% on Vocals, 60% on Drums, thanks'
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    gainAction(vocals.id, { gain: 0.75 }),
                    gainAction(drums.id, { gain: 0.6 }),
                ]);
            });
        });

        // The figure-first decibel head "-6 dB on Vocals" is not yet a level clause (#7462), so this
        // list grounds nothing, in either pairing: no level is bound to the wrong track.
        it.each([
            ['the stated pairing', -6, -3],
            ['the swapped pairing', -3, -6],
        ])(
            'refuses the figure-first decibel list, binding no level to the wrong track, for %s',
            (_name, vocalsDb, drumsDb) => {
                const result = bridge(
                    [gainCall(vocals.id, { gainDb: vocalsDb }), gainCall(drums.id, { gainDb: drumsDb })],
                    'set the volume to -6 dB on Vocals, Drums to -3 dB'
                );

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            }
        );

        it('does not ground the Drums level the Vocals-only call leaves out', () => {
            const result = bridge(
                [gainCall(vocals.id, { gainDb: -6 })],
                'set the volume to -6 dB on Vocals, Drums to -3 dB'
            );

            expect(result.actions).toEqual([]);
        });

        it('refuses the decibel figure-first continuation rather than bind a figure to the wrong track', () => {
            const prompt = 'set the volume to -6 dB on Vocals and -3 dB on Drums';
            const swapped = bridge([gainCall(vocals.id, { gainDb: -3 }), gainCall(drums.id, { gainDb: -6 })], prompt);
            const correct = bridge([gainCall(vocals.id, { gainDb: -6 }), gainCall(drums.id, { gainDb: -3 })], prompt);

            expect(swapped.actions).toEqual([]);
            expect(swapped.rejections).toEqual([ungrounded(0), ungrounded(1)]);
            expect(correct.actions).toEqual([]);
            expect(correct.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        // A decibel continuation does not merge into a percent list whose head states its figure first ("75% on
        // Vocals"): no figure is bound to the call's track there, so the whole scope would ground any call. The
        // list is withdrawn instead, and no set grounds, the stated pairing and the wrong one alike.
        it.each([
            'set the volume to 75% on Vocals, Drums to -6 dB',
            'set the volume to 75% on Vocals and Drums to -6 dB',
            'set the volume to 75% on Vocals, and Drums to -6 dB',
            'set the volume to 75% on Vocals, Drums at -6 dB',
        ])('refuses every pairing of the figure-first percent head with a decibel continuation in "%s"', (prompt) => {
            const stated = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gainDb: -6 })], prompt);
            const swapped = bridge([gainCall(vocals.id, { gainDb: -6 }), gainCall(drums.id, { gain: 0.75 })], prompt);

            expect(stated.actions).toEqual([]);
            expect(swapped.actions).toEqual([]);
        });

        it.each([
            ['set the volume to 75% on Vocals, 60% on Drums, Keys to -6 dB', { gainDb: -6 }],
            ['set the volume to 75% on Vocals, 60% on Drums, and Keys to -6 dB', { gainDb: -6 }],
            ['set the volume to 75% on Vocals, 60% on Drums and Keys to -6 dB', { gainDb: -6 }],
            ['set the volume to 75% on Vocals, 60% on Drums, Keys at -6 dB', { gainDb: -6 }],
            ['set the volume to 75% on Vocals, 60% on Drums and the Keys at -6 dB', { gainDb: -6 }],
            ['set the volume to 75% on Vocals, 60% on Drums, Keys down 6 dB', { deltaDb: -6 }],
            ['set the volume to 75% on Vocals, 60% on Drums, Drums to -6 dB', { gainDb: -6 }],
        ])('refuses every pairing beside the decibel continuation in "%s"', (prompt, keysValue) => {
            const stated = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 }), gainCall(keys.id, keysValue)],
                prompt
            );
            const rotated = bridge(
                [gainCall(vocals.id, { gain: 0.6 }), gainCall(drums.id, keysValue), gainCall(keys.id, { gain: 0.75 })],
                prompt
            );

            expect(stated.actions).toEqual([]);
            expect(rotated.actions).toEqual([]);
        });

        // A percent head that took in no continuation grounds alone only while no later unread clause names a
        // track beside a figure, since that clause may state another track's level no call answers.
        it.each([
            'set the volume to 75% on Vocals, Drums to -3 dB',
            'set the volume to 75% on Vocals, -3 dB on Drums',
            'set the volume to 75% on Vocals, mute Keys, 60% on Drums',
            'set Vocals volume to 75%, mute Keys, Drums to 60%',
            'set Vocals volume to 75%, Drums down to 60%',
            'set Vocals volume to 75%, Drums fader to 60%',
            'set the volume to 75% on Vocals, 60% in Drums',
            'set Vocals volume to 75%\nset Bass to 50%\nset Drums to 60%',
        ])('refuses a lone percent head beside the later track figure in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0)]);
        });

        // A stereo position is the pan call's only when it continues a pan clause. A clause with no action that
        // names a track beside a percent figure states that track's level, whatever word follows the figure
        // ("right now", "right of center"), so it withdraws the percent head on every route.
        const unownedSideClauses = [
            'set Vocals volume to 75%, Bass 60% right now',
            'set Vocals volume to 75%, Bass to 60% right away',
            'set Vocals volume to 75 percent, Bass 60 percent right now',
            'set Vocals volume to 75%, Bass 60% right here',
            'set Vocals volume to 75%, Bass 60% right on time',
            'set Vocals volume to 75%, Bass 20% right',
            'set Vocals volume to 75%, Bass to 20% left',
            'set Vocals volume to 75%, Bass hard right 20%',
            'set Vocals volume to 75%, Bass 20% to the right',
            'set Vocals volume to 75%, Bass to the right by 20%',
            'set Vocals volume to 75%, Bass 20% right of center',
        ];

        it.each(unownedSideClauses)('refuses the direct Vocals call beside the level clause in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0)]);
        });

        it.each(unownedSideClauses)('refuses the compiled Bass call beside the level clause in "%s"', (prompt) => {
            const result = bridgeCompiledGainList(prompt, [bass], projectContext, () => ({ gain: 0.75 }));

            expect(result.actions).toEqual([]);
        });

        it.each([
            'set Vocals volume to 75%, right now Bass to 60%',
            'set Vocals volume to 75%, right away Bass to 60%',
            'set Vocals volume to 75% and right now Bass 60%',
        ])('refuses a level clause that opens with a time word in "%s"', (prompt) => {
            const direct = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);
            const compiled = bridgeCompiledGainList(prompt, [bass], projectContext, () => ({ gain: 0.75 }));

            expect(direct.actions).toEqual([]);
            expect(compiled.actions).toEqual([]);
        });

        it('keeps the gain beside a pan clause and the position clauses that continue it', () => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 })],
                'set Vocals volume to 75%, pan Bass 20% left and Keys 30% right'
            );

            expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
            expect(result.rejections).toEqual([]);
        });

        // An unread level clause before the percent list states a level no call answers, so the list is
        // ambiguous and refuses, however the clause is led and separated from the list.
        const levelBeforeList = [
            'put Keys at 30%; set the volume to 45% on Bass and 60% on Drums',
            'Keys to 30%, set the volume to 45% on Bass, 60% on Drums',
            'set Keys to 30%. set the volume to 45% on Bass and 60% on Drums',
            '30% on Keys then set the volume to 45% on Bass and 60% on Drums',
            'turn Keys to 30% and then set the volume to 45% on Bass and 60% on Drums',
            'bring Keys to 30%; set the volume to 45% on Bass and 60% on Drums',
            'make Keys 30%, set the volume to 45% on Bass, 60% on Drums',
            'change Keys to 30%. set the volume to 45% on Bass and 60% on Drums',
            'Keys 30%; set the volume to 45% on Bass and 60% on Drums',
            // A list that opens each of its levels with its own verb is a list as well.
            'put Keys at 30%, set Bass volume to 45%, Drums to 60%',
        ];
        const bassDrumsValues: Record<string, number> = { [bass.id]: 0.45, [drums.id]: 0.6 };

        it.each(levelBeforeList)('refuses the direct list that follows the level clause in "%s"', (prompt) => {
            const result = bridge([gainCall(bass.id, { gain: 0.45 }), gainCall(drums.id, { gain: 0.6 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(2);
        });

        it.each(levelBeforeList)('refuses the compiled list that follows the level clause in "%s"', (prompt) => {
            const result = bridgeCompiledGainList(prompt, [bass, drums], projectContext, (track) => ({
                gain: bassDrumsValues[track.id] ?? 0,
            }));

            expect(result.actions).toEqual([]);
        });

        it('refuses the three-call list with a level clause and a "then" before it', () => {
            const result = bridge(
                [
                    gainCall(vocals.id, { gain: 0.75 }),
                    gainCall(bass.id, { gain: 0.45 }),
                    gainCall(drums.id, { gain: 0.6 }),
                ],
                'put Vocals at 75 percent; Keys volume to 30%, set the volume to 45% on Bass and then 60% on the Drums'
            );

            expect(result.actions).toEqual([]);
        });

        it('keeps the gains beside a real pan clause before the list', () => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                'pan Bass 30% left, Vocals volume to 75%, Drums volume to 60%'
            );

            expect(result.actions).toEqual([
                gainAction(vocals.id, { gain: 0.75 }),
                gainAction(drums.id, { gain: 0.6 }),
            ]);
        });

        // A percent scope no call answers withdraws every gain call of the request, so a stray rejected call
        // never hides an unanswered level and a wrong call is never kept beside it.
        it.each([
            [
                'set the volume to 75% on Vocals, 60% on Drums, and then set the volume to 45% on Bass',
                [vocals, drums, keys],
            ],
            ['set the volume to 75% on Vocals and set the volume to 60% on Drums, 45% on Bass', [vocals, drums, keys]],
            ['set the volume to 75% on Vocals and set the volume to 60% on Drums, 45% on Bass', [drums, bass, keys]],
        ])('refuses every gain call while a percent level is unanswered in "%s"', (prompt, tracks) => {
            const values: Record<string, number> = {
                [vocals.id]: 0.75,
                [drums.id]: 0.6,
                [bass.id]: 0.45,
                [keys.id]: 0.3,
            };
            const calls = tracks.map((track) => gainCall(track.id, { gain: values[track.id] ?? 0 }));
            const direct = bridge(calls, prompt);
            const compiled = bridgeCompiledGainList(prompt, tracks, projectContext, (track) => ({
                gain: values[track.id] ?? 0,
            }));

            expect(direct.actions).toEqual([]);
            expect(direct.rejections).toHaveLength(tracks.length);
            expect(compiled.actions).toEqual([]);
        });

        // A figure "from" introduces is the level a change starts at, never one the request asks for, so a
        // from-to request states one level and grounds on every route, as it does on main.
        it.each(['lower Vocals from 80% to 60%', 'set Vocals volume from 80% to 60%'])(
            'grounds the stated level of "%s" on the direct and compiled routes',
            (prompt) => {
                const direct = bridge([gainCall(vocals.id, { gain: 0.6 })], prompt);
                const compiled = bridgeCompiledGainList(prompt, [vocals], projectContext, () => ({ gain: 0.6 }));

                expect(direct.actions).toEqual([gainAction(vocals.id, { gain: 0.6 })]);
                expect(compiled.actions).toEqual([gainAction(vocals.id, { gain: 0.6 })]);
            }
        );

        // A "currently" figure beside the requested level is a second figure, so the single call is held to
        // two slots and refuses; recorded as it stands after the "from" exemption.
        it('records a request that states its present level after the figure', () => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], 'set Vocals volume to 75% (currently 80%)');

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0)]);
        });

        // A pan's percent is a stereo position its own call owns, never a track's level, so a pan clause that
        // names a track beside its figure withdraws no gain: the one gain call grounds at its stated value.
        // This row was an over-refusal before, and it dropped the gain of "Set Lead Vocal gain to 70%, pan ...".
        it('grounds a lone percent head beside a pan on another track', () => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], 'set Vocals volume to 75%, pan Bass 30% left');

            expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
            expect(result.rejections).toEqual([]);
        });

        // A clause that resolves no action and states a figure or names a track whole may state another track's
        // level, however a separator splits the two or however the figure is written, so a lone head is refused.
        it.each([
            'set Vocals volume to 75%, Drums, 60%',
            'set Vocals volume to 75%, Drums; 60%',
            'set Vocals volume to 75% and Drums to, 60%',
            'set Vocals volume to 75%,\nDrums\n60%',
            'set the volume to 75% on Vocals, 60%, on Drums',
            'set Vocals volume to 75%, Bass, -3 dB',
            'set the volume to 75% on Vocals, 60% on Drum',
            'set the volume to 75% on Vocals, 60%',
            'set Vocals volume to 75%, Bass to ⁵⁰%',
        ])('refuses a lone percent head beside the unread clause in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0)]);
        });

        it('refuses a lone percent head beside a VCA group level', () => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 })],
                'set Vocals volume to 75%, Strings to 60%',
                projectWithStringsGroup
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0)]);
        });

        // Any head that states a figure and no decibel figure is held to the lone-head rule, however it spells the
        // unit, and another action's clause that carries a level through "it" has no owner to answer it.
        it.each([
            'set Vocals volume to 75 pct, Drums to 60%',
            'set Vocals volume to 75 pc, Drums to 60%',
            'set Vocals volume to 75 per-cent, Drums to 60%',
            'set the volume to 75 pct on Vocals, 60% on Drums',
            'set the volume to 75% on Vocals, mute Drums and set it to 60%',
            'set the volume to 75% on Vocals, mute Drums, set it to 60%',
            'set the volume to 75% on Vocals, mute Drums then set it to 60%',
            'set Vocals volume to 75%, mute Drums and set it to 60%',
            'set Vocals volume to 75%, mute Drums and set it to -3 dB',
            'set the volume to 75% on Vocals, mute Drums, set it to -3 dB',
        ])('refuses the lone percent head of "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0)]);
        });

        // A gain clause that reads as no track level clause (a qualifier follows its figure) still states a
        // level no call answers, so it withdraws the read head like any other unread figure clause.
        it.each([
            'set Vocals volume to 75%, set Drums volume to 60% at bar 5',
            'set Vocals volume to 75%, set Drums volume to 60% only if it is loud',
            'set Vocals volume to 75%, set Drums volume to 60% instead',
            'set Vocals volume to 75% and set Drums volume to 60% on the Reverb send',
            'set Vocals volume to 75%, set Drums volume to 60% until bar 9',
            'set the volume to 75% on Vocals, set the volume to 60% on Drums only if loud',
        ])('refuses the lone head beside the qualified gain clause in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            // A range qualifier ("at bar 5") is refused by its own reason, any other as ungrounded.
            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        // A qualifier the splitter cuts off after a level clause pops that clause's scope; the head beside it
        // would then stand alone, so it is withdrawn too.
        it.each([
            'set Vocals volume to 75%, set Drums volume to 60%, only for now',
            'set Vocals volume to 75%, set Drums volume to 60%, in the chorus',
        ])('refuses the lone head beside a level clause its trailing qualifier unreads in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        // Withdrawing a read head clears every scope of the action, so the calls of the scopes read before it
        // are refused too and none grounds beside a level the request states but no call answers.
        it.each([
            'set Vocals volume to 75%, set Drums volume to 60%, Keys 40%',
            'set the volume to 75% on Vocals, set the volume to 60% on Drums, Keys 40%',
            'set Vocals volume to 75%. Set Bass volume to 50%. Keys 60%',
            'set Vocals volume to 75%, set Drums volume to 60%, set Bass to 50%',
        ])('refuses the call of every scope read before the unread clause in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        // A decibel scope after a percent head does not hide the head from the rule.
        it.each([
            ['set Vocals volume to 75%, set Drums volume to -6 dB, and 60% on Bass', projectContext],
            ['set Vocals volume to 75%, set Drums volume to -6 dB, Bass to 60%', projectContext],
            ['set Vocals volume to 75%, set Drums volume to -6 dB, Strings to 50%', projectWithStringsGroup],
        ])('refuses the percent head and the decibel scope beside the unread level in "%s"', (prompt, context) => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gainDb: -6 })],
                prompt,
                context
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
                { index: 1, name: 'setTrackGain' },
            ]);
        });

        // A level clause another fader owns ("on the master", "send to Reverb") is skipped as a scope, but it
        // still states a level that no call answers.
        it.each([
            ['set Vocals volume to 75% and set Drums volume to 60% on the master', projectContext],
            ['set Vocals volume to 75%, set Drums volume to 60% like the master', projectContext],
            ['set Vocals volume to 75% and set Drums volume to 60% (send to Reverb)', projectContext],
            ['set Vocals volume to 75%, set Strings volume to 60% on the master', projectWithStringsGroup],
        ])('refuses the lone head beside the level clause another fader owns in "%s"', (prompt, context) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt, context);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        // Audit of the clause loop's other skips: a clause that opens a scope of its own (a coordinated list, a
        // send set, a continuation, a directional clause) leaves a scope no call answers, so the count refuses.
        it.each([
            'set Vocals volume to 75%, set Drums and Keys volume to 60%',
            'set Vocals volume to 75%, set Drums and Keys volume to 60%, in the chorus',
            'set Vocals volume to 75%, set Drums and Keys volume to 60% only if loud',
        ])('refuses the call whose list scope the coordinated clause leaves unanswered in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        // The master level clause names a track beside a figure, so it states a level like any other. With the
        // Vocals call alone, that level has no call and the head is refused; with a call for each, the two
        // calls still refuse as before, since the master clause opens no scope of its own.
        it.each([
            ['the Vocals call alone', [gainCall(vocals.id, { gain: 0.75 })], [0]],
            ['a call for each', [gainCall(vocals.id, { gain: 0.75 }), gainCall(master.id, { gain: 0.6 })], [0, 1]],
        ])('pins the master level clause beside %s', (_label, calls, refusedIndexes) => {
            const result = bridge(calls, 'set Vocals volume to 75% and set the master volume to 60%');

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index }) => index)).toEqual(refusedIndexes);
        });

        // A withdrawal latches: once an unread clause states a level no call answers, every gain call of the
        // request is refused, however many scopes a later clause opens, so a later scope never grounds alone.
        it.each([
            ['set Vocals volume to 75%, Drums 60 percent, set Bass volume to 50%', projectContext],
            ['set Vocals volume to 75%, Drums 60% at bar 5, set Bass volume to 50%', projectContext],
            ['set Vocals volume to 75%, Drums to 60% in the chorus, set Bass volume to 50%', projectContext],
            ['set Vocals volume to 75%, Drums to 60% only if loud, set Bass volume to 50%', projectContext],
            ['set Vocals volume to 75%, Strings to 60%, set Bass volume to 50%', projectWithStringsGroup],
            ['set Vocals volume to 75%, set Master volume to 60%, set Bass volume to 50%', projectContext],
        ])('refuses the later scope after a withdrawal in "%s"', (prompt, context) => {
            const result = bridge([gainCall(bass.id, { gain: 0.5 })], prompt, context);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        it('refuses the later scope after a withdrawal and still grounds a mute that is no gain scope', () => {
            const result = bridge(
                [gainCall(bass.id, { gain: 0.5 }), { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } }],
                'set Vocals volume to 75%, Drums at 60%, set Bass volume to 50%, mute Keys'
            );

            expect(result.actions).toEqual([{ type: 'muteTrack', payload: { trackId: keys.id, muted: true } }]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        // With the mute written between the levels, its own grounding finds the target ambiguous (the clauses
        // around it name other tracks); that refusal is the mute's and does not come from the latch.
        it('pins the mute written between the levels as ambiguous, beside the refused gain', () => {
            const result = bridge(
                [gainCall(bass.id, { gain: 0.5 }), { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } }],
                'set Vocals volume to 75%, mute Keys, Drums at 60%, set Bass volume to 50%'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name, reason }) => ({ index, name, reason }))).toEqual([
                { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
                { index: 1, name: 'muteTrack', reason: 'Target trackId is ambiguous in the user request' },
            ]);
        });

        // The compiled route reads a two-track percent list the same way: the one merged list scope is a list,
        // so it is held to its two slots and a list compiled with one item refuses.
        const compiledPercentValue = (track: ProjectTrack) => (track.id === vocals.id ? { gain: 0.75 } : { gain: 0.6 });
        const compiledPercentPrompts = [
            'set Vocals volume to 75%, Drums to 60%',
            'set the volume to 75% on Vocals, 60% on Drums',
        ];

        it.each(compiledPercentPrompts)('refuses the compiled list that omits Drums in "%s"', (prompt) => {
            const result = bridgeCompiledGainList(prompt, [vocals], projectContext, compiledPercentValue);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        it.each(compiledPercentPrompts)('grounds the compiled list of both tracks in "%s"', (prompt) => {
            const result = bridgeCompiledGainList(prompt, [vocals, drums], projectContext, compiledPercentValue);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(vocals.id, { gain: 0.75 }),
                gainAction(drums.id, { gain: 0.6 }),
            ]);
        });

        it.each(compiledPercentPrompts)('refuses the compiled list with the values swapped in "%s"', (prompt) => {
            const swappedValue = (track: ProjectTrack) => (track.id === vocals.id ? { gain: 0.6 } : { gain: 0.75 });
            const result = bridgeCompiledGainList(prompt, [vocals, drums], projectContext, swappedValue);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index }) => index)).toEqual([0, 1]);
        });

        // A joiner that splits no clause ("-", "/", "plus", "&", "as well as", brackets) leaves one scope with
        // two figures. A compiled list is then held to the slots of those figures, so a swapped value or an
        // omitted track refuses instead of either figure satisfying either track.
        const compiledGains = (values: Record<string, number>) => (track: ProjectTrack) => ({
            gain: values[track.id] ?? 0,
        });
        const unsplitJoiners = ['-', '/', 'plus', '+', '&', 'as well as', 'with', 'while'];

        it.each(unsplitJoiners)('refuses the compiled swap beside the joiner "%s"', (joiner) => {
            const result = bridgeCompiledGainList(
                `set the volume to 75% on Vocals ${joiner} 60% on Drums`,
                [vocals, drums],
                projectContext,
                compiledGains({ [vocals.id]: 0.6, [drums.id]: 0.75 })
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index }) => index)).toEqual([0, 1]);
        });

        it('refuses the compiled swap beside a bracketed second level', () => {
            const result = bridgeCompiledGainList(
                'set the volume to 75% on Vocals (60% on Drums)',
                [vocals, drums],
                projectContext,
                compiledGains({ [vocals.id]: 0.6, [drums.id]: 0.75 })
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index }) => index)).toEqual([0, 1]);
        });

        it.each([
            ...unsplitJoiners.map((joiner) => `set Vocals volume to 75% ${joiner} Drums to 60%`),
            'set Vocals volume to 75% (Drums 60%)',
            'set Vocals volume to 75% (and Drums to 60%)',
            'set Vocals volume 75% Drums volume 60%',
        ])('refuses the compiled list that omits Drums in "%s"', (prompt) => {
            const result = bridgeCompiledGainList(
                prompt,
                [vocals],
                projectContext,
                compiledGains({ [vocals.id]: 0.75 })
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index }) => index)).toEqual([0]);
        });

        it.each(unsplitJoiners)('records the correct compiled pair beside the joiner "%s"', (joiner) => {
            const result = bridgeCompiledGainList(
                `set the volume to 75% on Vocals ${joiner} 60% on Drums`,
                [vocals, drums],
                projectContext,
                compiledGains({ [vocals.id]: 0.75, [drums.id]: 0.6 })
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ reason }) => reason)).toEqual([
                'Provider action is not grounded in the user request',
                'Provider action is not grounded in the user request',
            ]);
        });

        // The no-merge cases of issue #8599 are observed here, not fixed: each states two levels, so the
        // compiled list is held to its slots.
        it.each([
            ['set Vocals volume to 75%, Drums 60% louder', { [vocals.id]: 0.75, [drums.id]: 0.75 }, 2],
            ['set the volume to 75% on Vocals, 60% more on Drums', { [drums.id]: 0.75 }, 1],
            ['set the volume to 75% on Vocals and Drums, 60% on Bass', { [bass.id]: 0.75 }, 1],
            ['lower the volume 5% on Vocals, 60% on Drums', { [drums.id]: 0.05 }, 1],
        ])('refuses the #8599 prompt "%s"', (prompt, values, refused) => {
            const tracks = [vocals, drums, bass].filter((track) => track.id in values);
            const result = bridgeCompiledGainList(prompt, tracks, projectContext, compiledGains(values));

            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(refused);
        });

        // The direct route holds a percent scope to its levels as the compiled route does: a level stated for a
        // VCA group no call answers is a dropped change, never a Vocals change alone.
        const directJoiners = ['-', '–', '—', '/', '+', '&', '|', ':', '=', 'with', 'while', 'as well as', 'plus'];
        const directStringsPrompts = (joiner: string) => [
            `set the volume to 75% on Vocals ${joiner} 60% on Strings`,
            `set Strings volume to 60% ${joiner} Vocals to 75%`,
        ];

        it.each(directJoiners.flatMap(directStringsPrompts))(
            'refuses the direct Vocals call that drops the Strings level in "%s"',
            (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt, projectWithStringsGroup);

                expect(result.actions).toEqual([]);
                expect(result.rejections).toHaveLength(1);
            }
        );

        // A VCA group has no fader call, so the answered pair is the one a track named for the group's place
        // would give: both calls on tracks, the second level stated for the group. Recorded as it stands.
        it.each(directJoiners.flatMap(directStringsPrompts))('records the Vocals and Drums pair in "%s"', (prompt) => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                prompt,
                projectWithStringsGroup
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        // Other actions and pure decibel scopes keep origin/main's reading on the compiled route. Each
        // expectation below was run on origin/main (2255016693) in a detached worktree with this same row and
        // matched: main does not ground the correct decibel sets, and grounds only the first pan of a pair.
        const compiledDecibels = (values: Record<string, number>) => (track: ProjectTrack) => ({
            gainDb: values[track.id] ?? 0,
        });
        const compiledPans = (values: Record<string, number>) => (track: ProjectTrack) => ({
            pan: values[track.id] ?? 0,
        });

        it.each([
            'set Vocals volume to -3 dB - Drums to -6 dB',
            'set Vocals volume to -3 dB / Drums to -6 dB',
            'set Vocals volume to -3 dB plus Drums to -6 dB',
            'set Vocals volume to -3 dB & Drums to -6 dB',
            'set Vocals volume to -3 dB (Drums to -6 dB)',
            'set the volume to -3 dB on Vocals, -6 dB on Drums',
        ])('records the compiled decibel pair as main reads it in "%s"', (prompt) => {
            const result = bridgeCompiledGainList(
                prompt,
                [vocals, drums],
                projectContext,
                compiledDecibels({ [vocals.id]: -3, [drums.id]: -6 })
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        it('records the compiled decibel triple as main reads it', () => {
            const result = bridgeCompiledGainList(
                'set the volume to -3 dB on Vocals and -6 dB on Drums and -9 dB on Bass',
                [vocals, drums, bass],
                projectContext,
                compiledDecibels({ [vocals.id]: -3, [drums.id]: -6, [bass.id]: -9 })
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1), ungrounded(2)]);
        });

        it.each([
            'pan Drums 30% left - Bass 40% right',
            'pan Drums 30% left plus Bass 40% right',
            'pan Drums 30% left & Bass 40% right',
            'pan Drums 30% left (Bass 40% right)',
        ])('grounds the first pan of the compiled pair as main does in "%s"', (prompt) => {
            const result = bridgeCompiledPanList(
                prompt,
                [drums, bass],
                compiledPans({ [drums.id]: -30, [bass.id]: 40 })
            );

            expect(result.actions).toEqual([{ type: 'setTrackPan', payload: { trackId: drums.id, pan: -30 } }]);
            expect(result.rejections).toEqual([
                { index: 1, name: 'setTrackPan', reason: 'Provider value pan does not match the user request' },
            ]);
        });

        // Pre-existing on origin/main, not caused by the percent gate: a second decibel level stated after a
        // comma with no joiner of its own is not read as a second level, so Drums' -6 dB is refused as a
        // mismatch against the first figure. The same row on main gives the same result.
        it('records the compiled decibel list whose second level has no joiner of its own', () => {
            const result = bridgeCompiledGainList(
                'set Vocals volume to -3 dB, Drums -6 dB',
                [vocals, drums],
                projectContext,
                compiledDecibels({ [vocals.id]: -3, [drums.id]: -6 })
            );

            expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -3 } }]);
            expect(result.rejections).toEqual([
                { index: 1, name: 'setTrackGain', reason: 'Provider value gainDb does not match the user request' },
            ]);
        });

        // Pre-existing on origin/main (same row run there): the one scope applies to every compiled call, so
        // Drums grounds at the first figure, -3 dB, though the request states -6 dB for it.
        it('records the compiled decibel list that gives Drums the first figure', () => {
            const result = bridgeCompiledGainList(
                'set Vocals volume to -3 dB, Drums -6 dB',
                [vocals, drums],
                projectContext,
                compiledDecibels({ [vocals.id]: -3, [drums.id]: -3 })
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -3 } },
                { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -3 } },
            ]);
        });

        it('keeps a pure decibel pair with unsplit joiner as it was', () => {
            const result = bridge(
                [gainCall(drums.id, { gainDb: -6 }), gainCall(bass.id, { gainDb: -3 })],
                'set Drums to -6 dB - Bass to -3 dB'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        it('refuses the list beside a qualified gain clause', () => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                'set Vocals volume to 75%, Drums to 60%, set Bass volume to 40% at bar 5'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
                { index: 1, name: 'setTrackGain' },
            ]);
        });

        it('refuses the head beside a qualified gain clause and still grounds the mute after it', () => {
            const result = bridge(
                [
                    gainCall(vocals.id, { gain: 0.75 }),
                    { name: 'muteTrack', arguments: { trackId: bass.id, muted: true } },
                ],
                'set Vocals volume to 75%, set Drums volume to 60% at bar 5, mute Bass'
            );

            expect(result.actions).toEqual([{ type: 'muteTrack', payload: { trackId: bass.id, muted: true } }]);
            expect(result.rejections.map(({ index, name }) => ({ index, name }))).toEqual([
                { index: 0, name: 'setTrackGain' },
            ]);
        });

        // The withdrawal belongs to a fader-level scope: a mute scope stating a track position is no level.
        it('keeps the mute of track 1 beside a later figure clause, and refuses the verbless Drums gain', () => {
            // Track 1 is Drums in the fixture. "Drums to 60%" states no gain verb, so its call is not grounded.
            const result = bridge(
                [
                    { name: 'muteTrack', arguments: { trackId: drums.id, muted: true } },
                    gainCall(drums.id, { gain: 0.6 }),
                ],
                'mute track 1, Drums to 60%'
            );

            expect(result.actions).toEqual([{ type: 'muteTrack', payload: { trackId: drums.id, muted: true } }]);
            expect(result.rejections).toEqual([
                { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            ]);
        });

        // The same holds for a list: a clause that opens another action and carries a level through "it".
        it.each([
            'set Vocals volume to 75%, Drums to 60%, mute Bass and set it to 50%',
            'set Vocals volume to 75%, Drums to 60%, mute Bass and set it to -3 dB',
        ])('refuses the list beside the ownerless level in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        // A percent written other than as "75%" is no percent continuation, but it is still a figure that may
        // state another track's level, so a lone head beside it is refused rather than read.
        const writtenPercentPrompts = [
            'set Vocals volume to 75 percent, Drums to 60 percent',
            'set Vocals volume to 75 percent, Drums to 60%',
            'set the volume to 75 percent on Vocals and 60% on Drums',
            'set Vocals volume to ٧٥%, Drums to ٦٠%',
            'set Vocals volume to ７５%, Drums to ６０%',
            'set Vocals volume to 75％, Drums to 60％',
            'set the volume to 75％ on Vocals, 60％ on Drums',
            'set the volume to 75 per cent on Vocals, 60 per cent on Drums',
        ];
        it.each(writtenPercentPrompts)('refuses the Vocals-only call of "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0)]);
        });

        // The correct two-call set is read by no continuation reader either, so it refuses as well: no level is
        // bound to a wrong track.
        it.each(writtenPercentPrompts)('refuses the correct two calls of "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        it.each(['set Vocals volume to 75 percent', 'set Vocals volume to 75 percent, thanks a lot'])(
            'still grounds the lone head of "%s"',
            (prompt) => {
                const result = bridge([gainCall(vocals.id, { gain: 0.75 })], prompt);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([gainAction(vocals.id, { gain: 0.75 })]);
            }
        );

        it('refuses the list beside a bare figure on a third track', () => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                'set Vocals volume to 75%, Drums 60%, Bass to 50%'
            );

            expect(result.actions).toEqual([]);
        });

        it.each([
            ['set Vocals volume to 75%, thanks a lot', []],
            ['set Vocals volume to 75%, if possible', []],
            [
                'set Vocals volume to 75%, and mute Drums',
                [{ name: 'muteTrack', arguments: { trackId: drums.id, muted: true } }],
            ],
            ['set Vocals volume to 75%, set tempo to 120', [{ name: 'setTempo', arguments: { bpm: 120 } }]],
            [
                'set Vocals volume to 75%, solo Bass',
                [{ name: 'soloTrack', arguments: { trackId: bass.id, soloed: true } }],
            ],
        ])('still grounds a lone percent head beside the clause in "%s"', (prompt, otherCalls) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), ...otherCalls], prompt);

            expect(result.rejections.filter((entry) => entry.name === 'setTrackGain')).toEqual([]);
            expect(result.actions[0]).toEqual(gainAction(vocals.id, { gain: 0.75 }));
        });

        // A bar number or another bare number beside a track is no level, so another action's clause naming a
        // track beside one withdraws no percent head: main grounds every gain below. The compiled route cannot
        // express a mute or a tempo beside its gain list, so these rows read the direct route.
        const muteDrums = { name: 'muteTrack', arguments: { trackId: drums.id, muted: true } };
        const muteBass = { name: 'muteTrack', arguments: { trackId: bass.id, muted: true } };
        const setTempo = { name: 'setTempo', arguments: { bpm: 120 } };
        it.each([
            ['set Vocals volume to 75% and mute Drums at bar 5', [muteDrums], [[vocals, 0.75]]],
            ['set Vocals volume to 75% and mute Drums for 2 bars', [muteDrums], [[vocals, 0.75]]],
            [
                'set Vocals volume to 75% and Drums to 60% and mute Bass at bar 9',
                [muteBass],
                [
                    [vocals, 0.75],
                    [drums, 0.6],
                ],
            ],
            [
                'set Vocals volume to 75%, mute Drums at bar 5, set Bass volume to 60%',
                [muteDrums],
                [
                    [vocals, 0.75],
                    [bass, 0.6],
                ],
            ],
            [
                'set Vocals volume to 75% and set tempo to 120 and mute Drums 2 bars',
                [setTempo, muteDrums],
                [[vocals, 0.75]],
            ],
        ])('grounds the gains beside a bare number on another action in "%s"', (prompt, otherCalls, levels) => {
            const result = bridge(
                [...levels.map(([track, gain]) => gainCall(track.id, { gain })), ...otherCalls],
                prompt
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                ...levels.map(([track, gain]) => gainAction(track.id, { gain })),
                ...otherCalls.map((call) => ({ type: call.name, payload: call.arguments })),
            ]);
        });

        // A level written without a unit beside a track after a percent head is still a stated level, so a
        // clause with no action of its own that states one withdraws the list. Reading only a percent or a
        // decibel figure there let "set Vocals volume to 75%, Bass 60" ground Vocals alone and drop Bass.
        it.each([
            ['set Vocals volume to 75%, Bass 60', [vocals, bass]],
            ['set Vocals volume to 75%, Bass to 60', [vocals, bass]],
            ['set the volume to 75% on Vocals, 60% on Drums, Bass 50', [vocals, drums, bass]],
            ['set the volume to 75% on Vocals, 60 on Bass', [vocals, bass]],
            ['set Vocals volume to 75% and Drums to 60%, Bass at 50', [vocals, drums, bass]],
            ['set Vocals volume to 75%, Drums 60%, Bass 50', [vocals, drums, bass]],
        ])('refuses every call set, complete or partial, for "%s"', (prompt, tracks) => {
            const values: Record<string, number> = { [vocals.id]: 0.75, [drums.id]: 0.6, [bass.id]: 0.5 };
            const callsFor = (subset: ProjectTrack[]) =>
                subset.map((track) => gainCall(track.id, { gain: values[track.id] ?? 0 }));
            const callSets = [
                tracks,
                ...tracks.map((omitted) => tracks.filter((track) => track !== omitted)),
                tracks.slice(0, 1),
            ];

            for (const callSet of callSets) {
                expect(bridge(callsFor(callSet), prompt).actions).toEqual([]);
            }
            const compiled = bridgeCompiledGainList(prompt, tracks, projectContext, (track) => ({
                gain: values[track.id] ?? 0,
            }));

            expect(compiled.actions).toEqual([]);
        });

        // The refusal of an unanswered percent level names the track the request states it for, whichever other
        // reason a call might have been refused for.
        it('names the track whose stated level no call sets', () => {
            const unanswered =
                'The request states a level for Bass that no setTrackGain call sets, so no level change is grounded. Set every level the request states.';
            const result = bridge(
                [
                    gainCall(vocals.id, { gain: 0.75 }),
                    gainCall(drums.id, { gain: 0.6 }),
                    gainCall(keys.id, { gain: 0.3 }),
                ],
                'set the volume to 75% on Vocals, 60% on Drums, and then set the volume to 45% on Bass'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: unanswered },
                { index: 1, name: 'setTrackGain', reason: unanswered },
                { index: 2, name: 'setTrackGain', reason: unanswered },
            ]);
        });

        // A level clause another fader owns (the master) is skipped, so the percent continuation after it does
        // not continue the Vocals scope before it: the refusal is the plain ungrounded one, never an ambiguous
        // target from a Vocals scope that took Drums in.
        it('does not continue the percent scope before a skipped master level clause', () => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })],
                'set Vocals volume to 75%, set the master volume, Drums to 60%'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        // A standalone courtesy clause keeps the decibel continuation open.
        it('grounds both tracks of a decibel list across a courtesy clause', () => {
            const result = bridge(
                [gainCall(vocals.id, { gainDb: -6 }), gainCall(drums.id, { gainDb: -3 })],
                'set Vocals volume to -6 dB, please, Drums to -3 dB'
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                gainAction(vocals.id, { gainDb: -6 }),
                gainAction(drums.id, { gainDb: -3 }),
            ]);
        });

        // A skipped clause (a send or master level that opens no scope) between a figure-first percent head and
        // a decibel continuation does not let the continuation merge into that head either.
        it('refuses every pairing when a skipped master level separates the head from the continuation', () => {
            const prompt = 'set the volume to 75% on Vocals, set the master volume to -3 dB, Drums to -6 dB';
            const stated = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gainDb: -6 })], prompt);
            const swapped = bridge([gainCall(vocals.id, { gainDb: -6 }), gainCall(drums.id, { gain: 0.75 })], prompt);

            expect(stated.actions).toEqual([]);
            expect(swapped.actions).toEqual([]);
        });

        it('refuses a rotated set when a skipped send level separates the list from the continuation', () => {
            const rotated = bridge(
                [
                    gainCall(vocals.id, { gain: 0.6 }),
                    gainCall(drums.id, { gainDb: -6 }),
                    gainCall(keys.id, { gain: 0.75 }),
                ],
                'set the volume to 75% on Vocals, 60% on Drums, set the Bass send volume to 30%, Keys to -6 dB'
            );

            expect(rotated.actions).toEqual([]);
        });

        // A clause that names a track but states no figure, or opens another action with no track, leaves the list.
        it.each([
            [
                'set the volume to 75% on Vocals, 60% on Drums, solo Bass',
                { name: 'soloTrack', arguments: { trackId: bass.id, soloed: true } },
            ],
            [
                'set the volume to 75% on Vocals, 60% on Drums, mute Keys',
                { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } },
            ],
            [
                'set the volume to 75% on Vocals, 60% on Drums, set tempo to 120',
                { name: 'setTempo', arguments: { bpm: 120 } },
            ],
        ])('keeps the gain calls beside the figureless or trackless clause in "%s"', (prompt, otherCall) => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 }), otherCall],
                prompt
            );

            expect(result.rejections.filter((entry) => entry.name === 'setTrackGain')).toEqual([]);
            expect(result.actions.slice(0, 2)).toEqual([
                gainAction(vocals.id, { gain: 0.75 }),
                gainAction(drums.id, { gain: 0.6 }),
            ]);
        });

        // A track-first percent head binds each figure to its own track, so a decibel continuation still
        // grounds the stated pairing and refuses a wrong one, as on main.
        it.each([
            ['set Vocals volume to 75%, Drums to -6 dB'],
            ['set Vocals volume to 75% and Drums to -6 dB'],
            ['set Vocals volume to 75%, Drums at -6 dB'],
        ])('keeps the track-first percent head and decibel continuation of "%s" bound to its own tracks', (prompt) => {
            const stated = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gainDb: -6 })], prompt);
            const swapped = bridge([gainCall(vocals.id, { gainDb: -6 }), gainCall(drums.id, { gain: 0.75 })], prompt);

            expect(stated.rejections).toEqual([]);
            expect(stated.actions).toEqual([
                gainAction(vocals.id, { gain: 0.75 }),
                gainAction(drums.id, { gainDb: -6 }),
            ]);
            expect(swapped.actions).toEqual([]);
        });

        it('keeps a three-track track-first percent head and decibel continuation bound to its own tracks', () => {
            const prompt = 'set Vocals volume to 75%, Drums to 60%, Keys to -6 dB';
            const stated = bridge(
                [
                    gainCall(vocals.id, { gain: 0.75 }),
                    gainCall(drums.id, { gain: 0.6 }),
                    gainCall(keys.id, { gainDb: -6 }),
                ],
                prompt
            );
            const rotated = bridge(
                [
                    gainCall(vocals.id, { gain: 0.6 }),
                    gainCall(drums.id, { gainDb: -6 }),
                    gainCall(keys.id, { gain: 0.75 }),
                ],
                prompt
            );

            expect(stated.rejections).toEqual([]);
            expect(stated.actions).toHaveLength(3);
            expect(rotated.actions).toEqual([]);
        });

        it.each([
            'set the volume to 75% on Vocals, 60% on Drums, maybe set Bass volume to 50%',
            'set the volume to 75% on Vocals, 60% on Drums, do not set Bass volume to 50%',
        ])('refuses the list beside the hedged or negated level clause in "%s"', (prompt) => {
            const result = bridge([gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 })], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([ungrounded(0), ungrounded(1)]);
        });

        // An unread clause that opens this action but reads as no track level clause ("set Bass to 50%", which
        // takes no level noun) after a read percent list may state a level of its own, so the list is refused.
        it.each([
            ['set the volume to 75% on Vocals, 60% on Drums, set Bass to 50%', []],
            ['set the volume to 75% on Vocals, 60% on Drums, and set Bass to 50%', []],
            // Any figure beside a named track may state its level, whatever its unit.
            ['set the volume to 75% on Vocals, 60% on Drums, set Bass to 50 percent', []],
            ['set the volume to 75% on Vocals, 60% on Drums, set Bass to -6 dB', []],
            ['set the volume to 75% on Vocals, 60% on Drums, set Bass to 0.5', []],
            [
                'set the volume to 75% on Vocals, 60% on Drums, mute Keys, set Bass to 50%',
                [{ name: 'muteTrack', arguments: { trackId: keys.id, muted: true } }],
            ],
            [
                'set the volume to 75% on Vocals, 60% on Drums, set tempo to 120, set Bass to 50%',
                [{ name: 'setTempo', arguments: { bpm: 120 } }],
            ],
        ])('refuses the gain calls beside the unread action clause in "%s"', (prompt, otherCalls) => {
            const result = bridge(
                [gainCall(vocals.id, { gain: 0.75 }), gainCall(drums.id, { gain: 0.6 }), ...otherCalls],
                prompt
            );

            expect(result.rejections.filter((entry) => entry.name === 'setTrackGain')).toEqual([
                ungrounded(0),
                ungrounded(1),
            ]);
        });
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
        expect(result.rejections.map((rejection) => rejection.index)).toEqual([0, 1]);
    });

    it.each(rows)('grounds no gain on the compiled route in "$prompt"', ({ prompt, tracks, values }) => {
        const result = bridgeCompiledGainList(prompt, tracks, projectContext, (track) => ({
            gain: values[track.id] ?? 0,
        }));

        expect(result.actions).toEqual([]);
    });
});
