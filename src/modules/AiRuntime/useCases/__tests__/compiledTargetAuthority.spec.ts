import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { type ProjectContext } from '../../models/ProjectContext';
import { type BoundRequestProtections } from '../../models/ProposalGroundingBasis';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import { bridgeGroundedLlmToolCalls } from '../agentReference/bridgeGroundedLlmToolCalls';
import { compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { executeTransformCompile } from '../executeTransformCompile';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';
import { materializeTransformToolCalls } from '../materializeTransformToolCalls';
import { projectDeclarativeTransformSnapshot } from '../projectDeclarativeTransformSnapshot';

registerDeviceEnginePorts();

/**
 * A compiled command list proves which objects its selectors resolve to, never that the user asked
 * for them (#5295). A target the request protects or excludes is refused. A selector that picks
 * its targets by a whole name, a word-start name fragment or an owner track must pick them by
 * something the request states outside its restrictions and written values, or by its selection
 * reference when it names no object of that kind. Literal targets, owner picks in a request that
 * names and selects no track, and selections by role, kind, device type, condition or no filter
 * ground as the compiler resolves them.
 */

type ProjectTrack = ProjectContext['tracks'][number];
type CompiledItem = {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    selector?: {
        targetArgument: string;
        entity: 'track' | 'device' | 'clip' | 'automation-lane';
        where?: Record<string, string>;
        match?: { all?: Record<string, string>[]; any?: Record<string, string>[] };
        excludeIds?: string[];
        condition?: { field: 'muted'; equals: boolean };
        quantity: { unit: 'targets'; exactly: number };
    };
    dependsOn?: string[];
};

const REVISION = 'revision-compiled-target-authority';

function createTrack({
    id,
    name,
    kind = 'audio',
    devices = [],
    sends = [],
}: {
    id: string;
    name: string;
    kind?: ProjectTrack['kind'];
    devices?: ProjectTrack['devices'];
    sends?: ProjectTrack['sends'];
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
        clipCount: 0,
        deviceCount: devices.length,
        clips: [],
        devices,
        sends,
    };
}

const vocals = createTrack({
    id: 'track-vocals',
    name: 'Vocals',
    devices: [{ id: 'device-vocals-eq', type: 'builtin-eq', bypassed: false }],
});
const keys = createTrack({
    id: 'track-keys',
    name: 'Keys',
    kind: 'midi',
    devices: [{ id: 'device-keys-eq', type: 'builtin-eq', bypassed: false }],
});
const drumBus = createTrack({ id: 'track-drum-bus', name: 'Drum Bus', kind: 'bus' });
const drums = createTrack({
    id: 'track-drums',
    name: 'Drums',
    sends: [{ busId: drumBus.id, level: 1, preFader: false }],
});
const bass = createTrack({ id: 'track-bass', name: 'Bass' });
const master = createTrack({ id: 'master', name: 'Master', kind: 'master' });
const vocalsEq = vocals.devices[0]!;
const keysEq = keys.devices[0]!;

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
    tracks: [vocals, keys, drums, bass, drumBus, master],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
    availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
};

function trackItem(name: string, track: ProjectTrack, arguments_: Record<string, unknown>): CompiledItem {
    return {
        id: `${name}-${track.id}`,
        name,
        arguments: arguments_,
        selector: {
            targetArgument: 'trackId',
            entity: 'track',
            where: { name: track.name },
            quantity: { unit: 'targets', exactly: 1 },
        },
    };
}

/** Bypasses every device on one track, the selector "every device on <track>" compiles to. */
function bypassTrackDevicesItem(ownerId: string): CompiledItem {
    return {
        id: `bypass-devices-${ownerId}`,
        name: 'bypassDevice',
        arguments: { bypassed: true },
        selector: {
            targetArgument: 'deviceId',
            entity: 'device',
            where: { trackId: ownerId },
            quantity: { unit: 'targets', exactly: 1 },
        },
    };
}

function bypassItem(device: ProjectTrack['devices'][number], ownerId: string): CompiledItem {
    return {
        id: `bypass-${device.id}`,
        name: 'bypassDevice',
        arguments: { bypassed: true },
        selector: {
            targetArgument: 'deviceId',
            entity: 'device',
            where: { trackId: ownerId, type: device.type },
            quantity: { unit: 'targets', exactly: 1 },
        },
    };
}

const createPlateBusItem: CompiledItem = {
    id: 'create-plate-bus',
    name: 'createBus',
    arguments: { name: 'Plate Bus', binding: 'plate-bus' },
};

function compileEvidence(
    prompt: string,
    items: CompiledItem[],
    targetIds: string[],
    context: ProjectContext = projectContext
) {
    const compiled = compileArbitraryCommandList({
        context,
        revision: REVISION,
        calls: [
            {
                name: 'command.batch.propose',
                arguments: {
                    plan: {
                        semantic: { classification: 'simple', uncertainty: [] },
                        objective: prompt,
                        constraints: [],
                        scope: { targetIds, targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                        capabilityIds: [],
                        assetIds: [],
                        alternatives: [],
                        validationStrategy: [],
                        stoppingConditions: [],
                    },
                    list: { schemaVersion: 1, items },
                },
            },
        ],
    });
    if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
        throw new Error(`Expected the list to compile: ${JSON.stringify(compiled)}`);
    }
    return compiled.compilerEvidence;
}

function compileAndBridge(
    prompt: string,
    items: CompiledItem[],
    targetIds: string[],
    context: ProjectContext = projectContext,
    requestProtections?: BoundRequestProtections
) {
    const compilerEvidence = compileEvidence(prompt, items, targetIds, context);
    const input: Parameters<typeof bridgeGroundedLlmToolCalls>[0] = {
        calls: compilerEvidence.commands,
        compilerEvidence,
        context,
        projectRevision: REVISION,
        prompt,
    };
    if (requestProtections !== undefined) {
        input.requestProtections = requestProtections;
    }
    return bridgeGroundedLlmToolCalls(input);
}

function targetsOf(result: ReturnType<typeof compileAndBridge>, argument = 'trackId') {
    return result.actions.map((action) => (action.payload as Record<string, unknown>)[argument]);
}

function expectRefused(result: ReturnType<typeof compileAndBridge>, targetId: string, argument = 'trackId') {
    expect(targetsOf(result, argument)).not.toContain(targetId);
    expect(result.rejections).not.toEqual([]);
}

const SEND_DUCK_PROMPT = 'Duck the Drums send to the Drum Bus to -12 dB over bars 5 to 8.';

function sendDuckItem(track: ProjectTrack, busId: string): CompiledItem {
    return trackItem('automateParameterRange', track, {
        parameterId: `send:${busId}`,
        range: { startBar: 5, endBar: 8 },
        valueDb: -12,
    });
}

describe('a send destination the request names is not a competing track target', () => {
    it('grounds the sending track when the request also names the bus it sends to', () => {
        const result = compileAndBridge(SEND_DUCK_PROMPT, [sendDuckItem(drums, drumBus.id)], [drums.id, drumBus.id]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([drums.id]);
    });

    it('refuses a sending track the request does not name', () => {
        const result = compileAndBridge(
            'Duck the Vocals send to the Drum Bus to -12 dB over bars 5 to 8.',
            [sendDuckItem(drums, drumBus.id)],
            [drums.id, drumBus.id]
        );

        expectRefused(result, drums.id);
        expect(result.actions).toEqual([]);
    });
});

describe('a compiled selector cannot replace a target the request names', () => {
    it('refuses a gain selector for a track the request does not name', () => {
        const result = compileAndBridge(
            'set Vocals volume to 75%',
            [trackItem('setTrackGain', keys, { gain: 0.75 })],
            [keys.id]
        );

        expectRefused(result, keys.id);
        expect(result.actions).toEqual([]);
        // The selector picks Keys by a name the request never states.
        expect(result.rejections).toContainEqual({
            index: 0,
            name: 'setTrackGain',
            reason: 'Compiled target trackId is not authorized by the user request',
        });
    });

    it('refuses a gain selector for an unnamed track in the coordinated request', () => {
        const result = compileAndBridge(
            'set Vocals volume to 75% and set Drums and Bass volume to 50%',
            [
                trackItem('setTrackGain', keys, { gain: 0.75 }),
                trackItem('setTrackGain', drums, { gain: 0.5 }),
                trackItem('setTrackGain', bass, { gain: 0.5 }),
            ],
            [keys.id, drums.id, bass.id]
        );

        expectRefused(result, keys.id);
    });

    it('refuses an extra gain selector beside a compiled coordinated list', () => {
        const result = compileAndBridge(
            'turn Vocals up 1 dB and turn the Drums and the Bass down 3 dB',
            [
                trackItem('setTrackGain', vocals, { deltaDb: 1 }),
                trackItem('setTrackGain', keys, { deltaDb: 1 }),
                trackItem('setTrackGain', drums, { deltaDb: -3 }),
                trackItem('setTrackGain', bass, { deltaDb: -3 }),
            ],
            [vocals.id, keys.id, drums.id, bass.id]
        );

        expectRefused(result, keys.id);
    });

    it('refuses a gain selector replacing the single named track beside a compiled coordinated list', () => {
        const result = compileAndBridge(
            'turn Vocals up 1 dB and turn the Drums and the Bass down 3 dB',
            [
                trackItem('setTrackGain', keys, { deltaDb: 1 }),
                trackItem('setTrackGain', drums, { deltaDb: -3 }),
                trackItem('setTrackGain', bass, { deltaDb: -3 }),
            ],
            [keys.id, drums.id, bass.id]
        );

        expectRefused(result, keys.id);
    });

    it('refuses a pan selector for a track the request does not name', () => {
        const result = compileAndBridge(
            'pan Vocals 20% left',
            [trackItem('setTrackPan', keys, { pan: -20 })],
            [keys.id]
        );

        expectRefused(result, keys.id);
        expect(result.actions).toEqual([]);
    });

    it('refuses a selector for a track the request names only to protect it', () => {
        const result = compileAndBridge(
            'set Vocals volume to 75% but leave Keys alone',
            [trackItem('setTrackGain', keys, { gain: 0.75 })],
            [keys.id]
        );

        expectRefused(result, keys.id);
        expect(result.actions).toEqual([]);
    });

    it('refuses a device selector for a device on a track the request does not name', () => {
        const result = compileAndBridge('bypass the EQ on Vocals', [bypassItem(keysEq, keys.id)], [keysEq.id]);

        expectRefused(result, keysEq.id, 'deviceId');
        expect(result.actions).toEqual([]);
    });

    it('refuses a device selector off the track that owns the devices the request selects', () => {
        const result = compileAndBridge(
            'bypass every device on Vocals',
            [bypassTrackDevicesItem(keys.id)],
            [keysEq.id]
        );

        expectRefused(result, keysEq.id, 'deviceId');
        expect(result.actions).toEqual([]);
    });
});

function audioTrackGroupItem(): CompiledItem {
    return {
        id: 'group-audio-tracks',
        name: 'createVcaGroup',
        arguments: { name: 'Rhythm' },
        selector: {
            targetArgument: 'trackIds',
            entity: 'track',
            where: { kind: 'audio' },
            quantity: { unit: 'targets', exactly: 3 },
        },
    };
}

describe('a compiled set selector cannot widen the tracks the request names', () => {
    it('refuses a set selector reaching by name a track the request does not name', () => {
        const result = compileAndBridge(
            'create VCA group for Vocals and Drums named Rhythm',
            [
                {
                    id: 'group-named-tracks',
                    name: 'createVcaGroup',
                    arguments: { name: 'Rhythm' },
                    selector: {
                        targetArgument: 'trackIds',
                        entity: 'track',
                        match: {
                            any: [{ nameIncludes: 'Vocals' }, { nameIncludes: 'Drums' }, { nameIncludes: 'Bass' }],
                        },
                        quantity: { unit: 'targets', exactly: 3 },
                    },
                },
            ],
            [vocals.id, drums.id, bass.id]
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    it('grounds a set selector resolving exactly the tracks the request names', () => {
        const result = compileAndBridge(
            'create VCA group for Vocals, Drums and Bass named Rhythm',
            [audioTrackGroupItem()],
            [vocals.id, drums.id, bass.id]
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'createVcaGroup', payload: { name: 'Rhythm', trackIds: [vocals.id, drums.id, bass.id] } },
        ]);
    });
});

describe('a compiled selector cannot stand in for an object the same batch creates', () => {
    it('refuses an existing track selected where the request names only a track the batch creates', () => {
        const result = compileAndBridge(
            'Create a Plate Bus and set the Plate Bus volume to 50%',
            [createPlateBusItem, trackItem('setTrackGain', keys, { gain: 0.5 })],
            [keys.id]
        );

        expectRefused(result, keys.id);
    });

    it('grounds a selection sent to a bus the batch creates and the clause names', () => {
        const result = compileAndBridge(
            'Create a Plate Bus and send every audio track to the Plate Bus at -6 dB',
            [
                createPlateBusItem,
                {
                    id: 'send-audio-tracks',
                    name: 'addSend',
                    arguments: { busId: '$plate-bus', levelDb: -6 },
                    selector: {
                        targetArgument: 'trackId',
                        entity: 'track',
                        where: { kind: 'audio' },
                        quantity: { unit: 'targets', exactly: 3 },
                    },
                    dependsOn: [createPlateBusItem.id],
                },
            ],
            [vocals.id, drums.id, bass.id]
        );

        expect(result.rejections).toEqual([]);
        expect(
            result.actions
                .filter((action) => action.type === 'addSend')
                .map((action) => (action.payload as Record<string, unknown>).trackId)
        ).toEqual([vocals.id, drums.id, bass.id]);
    });

    it('grounds an existing track the request names beside a track the batch creates', () => {
        const result = compileAndBridge(
            'Create a Plate Bus, set its gain, then remove the Keys track.',
            [
                createPlateBusItem,
                {
                    id: 'gain-plate-bus',
                    name: 'setTrackGain',
                    arguments: { trackId: '$plate-bus', gain: 0.8 },
                    dependsOn: [createPlateBusItem.id],
                },
                trackItem('removeTrack', keys, {}),
            ],
            [keys.id]
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual(['createBus', 'setTrackGain', 'removeTrack']);
        expect(result.actions[2]?.payload).toEqual({ trackId: keys.id });
    });
});

describe('a compiled selector the request authorizes still grounds', () => {
    it('grounds a gain selector for the named track', () => {
        const result = compileAndBridge(
            'set Vocals volume to 75%',
            [trackItem('setTrackGain', vocals, { gain: 0.75 })],
            [vocals.id]
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([vocals.id]);
    });

    it('grounds a pan selector for the named track', () => {
        const result = compileAndBridge(
            'pan Vocals 20% left',
            [trackItem('setTrackPan', vocals, { pan: -20 })],
            [vocals.id]
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([vocals.id]);
    });

    it('grounds a device selector for the named device on the named track', () => {
        const result = compileAndBridge('bypass the EQ on Vocals', [bypassItem(vocalsEq, vocals.id)], [vocalsEq.id]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([vocalsEq.id]);
    });

    it('grounds a device selector on the track that owns the devices the request selects', () => {
        const result = compileAndBridge(
            'bypass every device on Vocals',
            [bypassTrackDevicesItem(vocals.id)],
            [vocalsEq.id]
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([vocalsEq.id]);
    });

    it('grounds a compiled coordinated list beside a single named track', () => {
        const result = compileAndBridge(
            'turn Vocals up 1 dB and turn the Drums and the Bass down 3 dB',
            [
                trackItem('setTrackGain', vocals, { deltaDb: 1 }),
                trackItem('setTrackGain', drums, { deltaDb: -3 }),
                trackItem('setTrackGain', bass, { deltaDb: -3 }),
            ],
            [vocals.id, drums.id, bass.id]
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([vocals.id, drums.id, bass.id]);
    });

    it('grounds a bounded selector over every audio track', () => {
        const result = compileAndBridge(
            'mute all audio tracks',
            [
                {
                    id: 'all-audio-tracks',
                    name: 'muteTrack',
                    arguments: { muted: true },
                    selector: {
                        targetArgument: 'trackId',
                        entity: 'track',
                        where: { kind: 'audio' },
                        quantity: { unit: 'targets', exactly: 3 },
                    },
                },
            ],
            [vocals.id, drums.id, bass.id]
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([vocals.id, drums.id, bass.id]);
    });
});

const UNAUTHORIZED_TRACK = 'Compiled target trackId is not authorized by the user request';
const UNGROUNDED_TRACK = 'Target trackId is not grounded in the user request';
const MISMATCHED_TRACK = 'Provider target trackId does not match the uniquely grounded project reference';
const PROTECTED_TRACK = 'Compiled target trackId is protected or excluded';

const mixVocals = createTrack({
    id: 'track-mix-vocals',
    name: 'Vocals',
    devices: [
        { id: 'device-mix-vocals-eq', type: 'builtin-eq', bypassed: false },
        { id: 'device-mix-vocals-compressor', type: 'builtin-compressor', bypassed: false },
    ],
});
const mixKeys = createTrack({
    id: 'track-mix-keys',
    name: 'Keys',
    kind: 'midi',
    devices: [{ id: 'device-mix-keys-eq', type: 'builtin-eq', bypassed: false }],
});
const mixDrums = createTrack({ id: 'track-mix-drums', name: 'Drums' });
const mixBass = createTrack({ id: 'track-mix-bass', name: 'Bass' });
const mixGuitar = createTrack({ id: 'track-mix-guitar', name: 'Guitar' });
const mixReverbBus = createTrack({ id: 'track-mix-reverb-bus', name: 'Reverb Bus', kind: 'bus' });
const mixDrumBus = createTrack({ id: 'track-mix-drum-bus', name: 'Drum Bus', kind: 'bus' });
const mixVocalsEq = mixVocals.devices[0]!;
const mixVocalsCompressor = mixVocals.devices[1]!;
const mixKeysEq = mixKeys.devices[0]!;

const mixContext: ProjectContext = {
    ...projectContext,
    tracks: [mixVocals, mixKeys, mixDrums, mixBass, mixGuitar, mixReverbBus, mixDrumBus, master],
    availableDeviceTypes: [
        { id: 'builtin-eq', name: 'EQ' },
        { id: 'builtin-compressor', name: 'Compressor' },
    ],
};

function compileMix(prompt: string, items: CompiledItem[]) {
    return compileAndBridge(prompt, items, [], mixContext);
}

function addDeviceItem(track: ProjectTrack, deviceType: string): CompiledItem {
    return trackItem('addDevice', track, { deviceType });
}

function everyAudioTrackExceptVocals(name: string, arguments_: Record<string, unknown>): CompiledItem {
    return {
        id: `${name}-audio-tracks`,
        name,
        arguments: arguments_,
        selector: {
            targetArgument: 'trackId',
            entity: 'track',
            where: { kind: 'audio' },
            excludeIds: [mixVocals.id],
            quantity: { unit: 'targets', exactly: 3 },
        },
    };
}

describe('a selection never reaches a track the request excepts', () => {
    function compileMixedPrefix(track: ProjectTrack, protection?: string) {
        let prompt = `turn ${track.name} down 3 dB; add an EQ to every audio track except Vocals`;
        if (protection !== undefined) {
            prompt += `; ${protection}`;
        }
        const compiled = executeTransformCompile({
            call: {
                name: 'transform.compile',
                arguments: {
                    document: JSON.stringify({
                        schemaVersion: 1,
                        name: 'mix-protected-prefix',
                        seed: 7,
                        variables: {},
                        selectors: {},
                        steps: [
                            {
                                id: 'prefix-gain',
                                kind: 'emit',
                                operation: 'setTrackGain',
                                arguments: { trackId: { literal: track.id }, deltaDb: { literal: -3 } },
                            },
                        ],
                        assertions: [],
                    }),
                },
            },
            callId: 'compile-prefix',
            turn: 1,
            snapshot: projectDeclarativeTransformSnapshot(mixContext, REVISION),
        });
        expect(compiled.receipt.status).toBe('success');
        if (compiled.commands === null) {
            throw new Error('Expected the real transform compiler to emit the requested gain prefix.');
        }
        const retained: RetainedCompilation = {
            kind: 'transform',
            callId: compiled.receipt.callId,
            revision: REVISION,
            commands: compiled.commands,
        };
        const transformCalls = materializeTransformToolCalls([retained]);
        expect(transformCalls).toEqual([{ name: 'setTrackGain', arguments: { trackId: track.id, deltaDb: -3 } }]);
        const compilerEvidence = compileEvidence(
            prompt,
            [
                roleItem(
                    'addDevice',
                    { deviceType: 'builtin-eq' },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                    4
                ),
            ],
            [],
            mixContext
        );
        const calls = [...transformCalls, ...compilerEvidence.commands];
        const result = bridgeGroundedLlmToolCalls({
            calls,
            compilerEvidence,
            context: mixContext,
            prompt,
            projectRevision: REVISION,
            transformProof: { revision: REVISION, creativeAuthorityId: null, compilations: [retained] },
        });
        return { result, calls, compilerEvidence, prompt, retained, transformCalls };
    }

    it('retains a real safe transform prefix beside a rejected compiler member without authorizing execution', () => {
        const mixed = compileMixedPrefix(mixGuitar);

        expect(targetsOf(mixed.result)).toEqual([mixGuitar.id, mixDrums.id, mixBass.id, mixGuitar.id]);
        expect(mixed.result.rejections).toEqual([{ index: 1, name: 'addDevice', reason: PROTECTED_TRACK }]);
        expect(
            groundCompiledCommandBatch({
                toolCalls: mixed.calls,
                compilerEvidence: mixed.compilerEvidence,
                context: mixContext,
                prompt: mixed.prompt,
                projectRevision: REVISION,
                workflowCapabilityId: undefined,
                selectedCompilations: [mixed.retained],
                transformCommands: mixed.transformCalls,
                transformTargetIds: [mixGuitar.id],
                creativeAuthority: undefined,
                providerProposal: null,
            })
        ).toMatchObject({
            status: 'rejected',
            rejectionReason: `Provider action rejected: addDevice: ${PROTECTED_TRACK}`,
        });
    });

    it('refuses a real protected transform prefix before compiler siblings are admitted', () => {
        const mixed = compileMixedPrefix(mixVocals, 'leave Vocals alone');

        expect(mixed.result.actions).toEqual([]);
        expect(mixed.result.rejections).toEqual([
            { index: 0, name: '<batch>', reason: 'Transform compilation includes a protected or unresolved target' },
        ]);
    });

    it('refuses the excepted track a kind selection reaches', () => {
        const result = compileMix('add an EQ to every audio track except Vocals', [
            roleItem(
                'addDevice',
                { deviceType: 'builtin-eq' },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                4
            ),
        ]);

        expect(targetsOf(result)).toEqual([mixDrums.id, mixBass.id, mixGuitar.id]);
        expect(result.rejections).toEqual([{ index: 0, name: 'addDevice', reason: PROTECTED_TRACK }]);
    });

    it('refuses the executable compiled batch when per-target admission rejects a protected member', () => {
        const prompt = 'add an EQ to every audio track except Vocals';
        const compilerEvidence = compileEvidence(
            prompt,
            [
                roleItem(
                    'addDevice',
                    { deviceType: 'builtin-eq' },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                    4
                ),
            ],
            [],
            mixContext
        );
        const result = groundCompiledCommandBatch({
            toolCalls: compilerEvidence.commands,
            compilerEvidence,
            context: mixContext,
            prompt,
            projectRevision: REVISION,
            workflowCapabilityId: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });

        expect(result).toMatchObject({
            status: 'rejected',
            rejectionReason: `Provider action rejected: addDevice: ${PROTECTED_TRACK}`,
        });
    });
});

describe('whole-track compiled protections include owned targets', () => {
    const context: ProjectContext = {
        ...mixContext,
        tracks: [
            {
                ...mixVocals,
                clipCount: 1,
                clips: [
                    { id: 'clip-owner-vocals', name: 'Verse', type: 'audio', startBeat: 0, endBeat: 8, noteCount: 0 },
                ],
            },
            {
                ...mixKeys,
                clipCount: 1,
                clips: [{ id: 'clip-owner-keys', name: 'Verse', type: 'midi', startBeat: 0, endBeat: 8, noteCount: 0 }],
            },
            master,
        ],
        automationLanes: [mixVocals, mixKeys].map((track): NonNullable<ProjectContext['automationLanes']>[number] => ({
            id: `lane-owner-${track.name.toLowerCase()}`,
            trackId: track.id,
            parameterId: 'volume',
            name: 'Volume',
            enabled: true,
            minValue: 0,
            maxValue: 1,
            points: [{ beat: 0, value: 0.5, curve: 'linear' }],
        })),
    };
    const cases: Array<{
        kind: string;
        request: string;
        item: CompiledItem;
        argument: string;
        kept: string;
    }> = [
        {
            kind: 'device',
            request: 'bypass the EQs',
            item: roleItem(
                'bypassDevice',
                { bypassed: true },
                { targetArgument: 'deviceId', entity: 'device', where: { type: 'builtin-eq' } },
                2
            ),
            argument: 'deviceId',
            kept: mixVocalsEq.id,
        },
        {
            kind: 'clip',
            request: 'mute the Verse clips',
            item: roleItem(
                'muteClip',
                { muted: true },
                { targetArgument: 'clipId', entity: 'clip', match: { all: [{ nameIncludes: 'Verse' }] } },
                2
            ),
            argument: 'clipId',
            kept: 'clip-owner-vocals',
        },
        {
            kind: 'automation lane',
            request: 'invert automation of the Volume lanes',
            item: roleItem(
                'invertAutomation',
                {},
                { targetArgument: 'laneId', entity: 'automation-lane', match: { all: [{ nameIncludes: 'Volume' }] } },
                2
            ),
            argument: 'laneId',
            kept: 'lane-owner-vocals',
        },
    ];

    it.each(cases)('retains permitted $kind targets beside a protected owner', ({ request, item, argument, kept }) => {
        const result = compileAndBridge(`${request} but leave Keys alone`, [item], [], context);

        expect(targetsOf(result, argument)).toEqual([kept]);
        expect(result.rejections).toEqual([
            { index: 1, name: item.name, reason: `Compiled target ${argument} is protected or excluded` },
        ]);
    });

    it('retains a frozen whole owner independently of its separately protected clip', () => {
        const prompt = 'bypass the EQs; leave Keys alone; leave selected clips unchanged';
        const requestProtections: BoundRequestProtections = {
            request: prompt,
            facts: {
                protectedUnchanged: [
                    { id: mixKeys.id, name: mixKeys.name },
                    { id: 'clip-owner-keys', name: 'Verse' },
                ],
                protectedControls: [],
            },
            resolvedTrackClauses: [],
        };
        const result = compileAndBridge(
            prompt,
            [
                roleItem(
                    'bypassDevice',
                    { bypassed: true },
                    { targetArgument: 'deviceId', entity: 'device', where: { type: 'builtin-eq' } },
                    2
                ),
            ],
            [],
            { ...context, selectedTrackId: mixVocals.id },
            requestProtections
        );

        expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id]);
        expect(result.rejections).toEqual([
            {
                index: 1,
                name: 'bypassDevice',
                reason: 'Compiled target deviceId is protected or excluded',
            },
        ]);
    });

    it.each(cases)(
        'retains frozen $kind owner protection after selection moves',
        ({ request, item, argument, kept }) => {
            const prompt = `${request} but leave the selected track alone`;
            const requestProtections: BoundRequestProtections = {
                request: prompt,
                facts: {
                    protectedUnchanged: [{ id: mixKeys.id, name: mixKeys.name }],
                    protectedControls: [],
                },
                resolvedTrackClauses: [{ start: prompt.indexOf('leave'), end: prompt.length }],
            };
            const result = compileAndBridge(
                prompt,
                [item],
                [],
                { ...context, selectedTrackId: mixVocals.id },
                requestProtections
            );

            expect(targetsOf(result, argument)).toEqual([kept]);
            expect(result.rejections).toEqual([
                {
                    index: 1,
                    name: item.name,
                    reason: `Compiled target ${argument} is protected or excluded`,
                },
            ]);
        }
    );
});

describe('a name stated only inside a protection picks no target', () => {
    it('refuses a set member picked by a name the request states only inside a track it protects', () => {
        const bassDiTrack = createTrack({ id: 'track-bass-di', name: 'Bass DI' });
        const result = compileAndBridge(
            'create VCA group named Low but leave Bass DI alone',
            [
                {
                    id: 'group-bass',
                    name: 'createVcaGroup',
                    arguments: { name: 'Low' },
                    selector: {
                        targetArgument: 'trackIds',
                        entity: 'track',
                        where: { name: 'Bass' },
                        quantity: { unit: 'targets', exactly: 1 },
                    },
                },
            ],
            [],
            { ...projectContext, tracks: [vocals, keys, drums, bass, bassDiTrack, master] }
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    it('refuses a track picked by a name the request states only in the clip it protects', () => {
        const bassWithVerse: ProjectTrack = {
            ...bass,
            clipCount: 1,
            clips: [
                { id: 'clip-bass-verse', name: 'Bass Verse', type: 'audio', startBeat: 0, endBeat: 8, noteCount: 0 },
            ],
        };
        const result = compileAndBridge(
            'set the volume to 75% but leave Bass Verse alone',
            [trackItem('setTrackGain', bass, { gain: 0.75 })],
            [bass.id],
            { ...projectContext, tracks: [vocals, keys, drums, bassWithVerse, master] }
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({
            index: 0,
            name: 'setTrackGain',
            reason: 'Compiled target trackId is not authorized by the user request',
        });
    });
});

describe('a compiled selector cannot take authority the request does not give', () => {
    it.each(['set Vocalz volume to 75%', 'set Vocal volume to 75%'])(
        'refuses a selector where "%s" only approximates a track name',
        (prompt) => {
            const result = compileMix(prompt, [trackItem('setTrackGain', mixKeys, { gain: 0.75 })]);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
        }
    );

    it('refuses a selection member the request protects', () => {
        const result = compileMix('set the volume of the audio tracks to 75% but leave Keys alone', [
            trackItem('setTrackGain', mixKeys, { gain: 0.75 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: PROTECTED_TRACK });
    });

    it('refuses a selection member that meets the selection but the request protects', () => {
        const result = compileMix('set the volume of the audio tracks to 75% but leave Guitar alone', [
            trackItem('setTrackGain', mixGuitar, { gain: 0.75 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: PROTECTED_TRACK });
    });

    it('refuses a device on a track the request protects', () => {
        const result = compileMix('bypass the EQs but leave Keys alone', [bypassItem(mixKeysEq, mixKeys.id)]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({
            index: 0,
            name: 'bypassDevice',
            reason: 'Compiled target deviceId is protected or excluded',
        });
    });

    it('refuses a selector for a request that names and selects no track', () => {
        const result = compileMix('set volume to 75%', [trackItem('setTrackGain', mixKeys, { gain: 0.75 })]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });
});

describe('compiled selectors for objects the request names or selects still ground', () => {
    it('grounds one selector resolving both named tracks', () => {
        const result = compileMix('add a compressor to Vocals and Bass', [
            {
                id: 'compress-vocals-and-bass',
                name: 'addDevice',
                arguments: { deviceType: 'builtin-compressor' },
                selector: {
                    targetArgument: 'trackId',
                    entity: 'track',
                    match: { any: [{ nameIncludes: 'Vocals' }, { nameIncludes: 'Bass' }] },
                    quantity: { unit: 'targets', exactly: 2 },
                },
            },
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixBass.id]);
    });

    it('grounds one selector per named track', () => {
        const result = compileMix('add a compressor to Vocals and Bass', [
            addDeviceItem(mixVocals, 'builtin-compressor'),
            addDeviceItem(mixBass, 'builtin-compressor'),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixBass.id]);
    });

    it('grounds a selector for each of three named tracks', () => {
        const result = compileMix('add an EQ to Drums, Bass and Guitar', [
            addDeviceItem(mixDrums, 'builtin-eq'),
            addDeviceItem(mixBass, 'builtin-eq'),
            addDeviceItem(mixGuitar, 'builtin-eq'),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixDrums.id, mixBass.id, mixGuitar.id]);
    });

    it('grounds sources beside the destinations the request routes them to', () => {
        const result = compileMix('route Vocals to the Reverb Bus and Keys to the Drum Bus', [
            trackItem('setTrackOutput', mixVocals, { outputId: mixReverbBus.id }),
            trackItem('setTrackOutput', mixKeys, { outputId: mixDrumBus.id }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.payload)).toEqual([
            expect.objectContaining({ trackId: mixVocals.id, outputId: mixReverbBus.id }),
            expect.objectContaining({ trackId: mixKeys.id, outputId: mixDrumBus.id }),
        ]);
    });

    it('grounds both named devices on one named track', () => {
        const result = compileMix('bypass the EQ and the compressor on Vocals', [
            bypassItem(mixVocalsEq, mixVocals.id),
            bypassItem(mixVocalsCompressor, mixVocals.id),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id, mixVocalsCompressor.id]);
    });

    it('grounds a named device on each of two named tracks', () => {
        const result = compileMix('bypass the EQ on Vocals and the EQ on Keys', [
            bypassItem(mixVocalsEq, mixVocals.id),
            bypassItem(mixKeysEq, mixKeys.id),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id, mixKeysEq.id]);
    });

    it('grounds a bounded selection less the track it excepts', () => {
        const result = compileMix('add an EQ to every audio track except Vocals', [
            everyAudioTrackExceptVocals('addDevice', { deviceType: 'builtin-eq' }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixDrums.id, mixBass.id, mixGuitar.id]);
    });

    it('grounds a bounded selection less the track it names as other than the selection', () => {
        const result = compileMix('lower every audio track other than Vocals by 3 dB', [
            everyAudioTrackExceptVocals('setTrackGain', { deltaDb: -3 }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixDrums.id, mixBass.id, mixGuitar.id]);
    });

    it('refuses that selection when words after its figure name another control', () => {
        const result = compileMix('lower every audio track other than Vocals by 3 dB on the send', [
            everyAudioTrackExceptVocals('setTrackGain', { deltaDb: -3 }),
        ]);

        expect(targetsOf(result)).toEqual([]);
    });
});

const renameTrack: ProjectTrack = {
    ...createTrack({ id: 'track-rename-bass', name: 'Bass' }),
    clipCount: 2,
    clips: [
        { id: 'clip-rename-verse', name: 'Bass Verse', type: 'audio', startBeat: 0, endBeat: 8, noteCount: 0 },
        { id: 'clip-rename-lead', name: 'Lead', type: 'audio', startBeat: 8, endBeat: 16, noteCount: 0 },
    ],
};
const renameContext: ProjectContext = {
    ...projectContext,
    tracks: [renameTrack, master],
    selectedTrackId: renameTrack.id,
    selectedClipId: 'clip-rename-verse',
    selectedClipIds: ['clip-rename-verse'],
};

function renameClip(prompt: string, clipName: string) {
    return compileAndBridge(
        prompt,
        [
            {
                id: 'rename-clip',
                name: 'renameClip',
                arguments: { name: 'Bridge Solo' },
                selector: {
                    targetArgument: 'clipId',
                    entity: 'clip',
                    where: { name: clipName },
                    quantity: { unit: 'targets', exactly: 1 },
                },
            },
        ],
        [],
        renameContext
    );
}

describe('a compiled clip rename answers to the request that names its source', () => {
    it('records only the protected clip in the initial sibling-rename facts', () => {
        const result = groundCompiledCommandBatch({
            toolCalls: [{ name: 'renameClip', arguments: { clipId: 'clip-rename-lead', name: 'Bridge Solo' } }],
            compilerEvidence: undefined,
            context: renameContext,
            prompt: 'rename Lead to Bridge Solo; leave Bass Verse unchanged',
            projectRevision: REVISION,
            workflowCapabilityId: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });

        expect(result.status).toBe('grounded');
        if (result.status !== 'grounded') {
            throw new Error('Expected the sibling clip rename to ground before recording its protections.');
        }
        expect(result.protectionFacts).toEqual({
            protectedUnchanged: [{ id: 'clip-rename-verse', name: 'Bass Verse' }],
            protectedControls: [],
        });
    });

    it('grounds the named source clip when a protected clip name contains the track name', () => {
        const result = renameClip('rename Lead to Bridge Solo; leave Bass Verse unchanged', 'Lead');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'renameClip', payload: { clipId: 'clip-rename-lead', name: 'Bridge Solo' } },
        ]);
    });

    it('grounds the selected clip a request renames without naming it', () => {
        const result = renameClip('rename clip to Bridge Solo', 'Bass Verse');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'renameClip', payload: { clipId: 'clip-rename-verse', name: 'Bridge Solo' } },
        ]);
    });

    it('refuses a selector for a clip the request does not rename', () => {
        const result = renameClip('rename Lead to Bridge Solo', 'Bass Verse');

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    it('refuses a selector for the clip the request protects', () => {
        const result = renameClip('rename Lead to Bridge Solo; leave Lead unchanged', 'Lead');

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    it.each(["rename Lead to Bridge Solo; don't lock Lead", "rename Lead to Bridge Solo; don't mute Lead"])(
        'does not refuse the rename because a state-verb prohibition names the clip in "%s"',
        (prompt) => {
            const result = renameClip(prompt, 'Lead');

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'renameClip', payload: { clipId: 'clip-rename-lead', name: 'Bridge Solo' } },
            ]);
        }
    );
});

function roleTrack(
    id: string,
    name: string,
    role: string,
    devices: ProjectTrack['devices'] = [],
    kind: ProjectTrack['kind'] = 'audio'
): ProjectTrack {
    return {
        ...createTrack({ id, name, kind, devices }),
        canonicalRole: { role, source: 'authored', evidence: 'authored-role' },
    };
}

const leadVox = roleTrack('track-role-lead-vox', 'Lead Vox', 'lead vocal', [
    { id: 'device-lead-vox-compressor', type: 'builtin-compressor', bypassed: false },
    { id: 'device-lead-vox-reverb', type: 'builtin-reverb', bypassed: false },
]);
const backingVoxOne = roleTrack('track-role-bv-1', 'BV 1', 'backing vocal', [
    { id: 'device-bv-1-compressor', type: 'builtin-compressor', bypassed: false },
    { id: 'device-bv-1-reverb', type: 'builtin-reverb', bypassed: false },
]);
const backingVoxTwo = roleTrack('track-role-bv-2', 'BV 2', 'backing vocal');
const kickIn = roleTrack('track-role-kick-in', 'Kick In', 'kick');
const snareTop = roleTrack('track-role-snare-top', 'Snare Top', 'snare');
const bassDi = roleTrack('track-role-bass-di', 'Bass DI', 'bass');
const gtrLeft = roleTrack('track-role-gtr-l', 'Gtr L', 'guitar');
const gtrRight = roleTrack('track-role-gtr-r', 'Gtr R', 'guitar');
const auxVerb = roleTrack(
    'track-role-aux-verb',
    'Aux Verb',
    'bus',
    [{ id: 'device-aux-verb-reverb', type: 'builtin-reverb', bypassed: false }],
    'bus'
);
const auxDelay = roleTrack('track-role-aux-delay', 'Aux Delay', 'bus', [], 'bus');
const moogLead = roleTrack('track-role-moog-lead', 'Moog Lead', 'synth');
const rhodes = roleTrack('track-role-rhodes', 'Rhodes', 'keys');

const roleContext: ProjectContext = {
    ...projectContext,
    tracks: [
        leadVox,
        backingVoxOne,
        backingVoxTwo,
        kickIn,
        snareTop,
        bassDi,
        gtrLeft,
        gtrRight,
        auxVerb,
        auxDelay,
        moogLead,
        rhodes,
        master,
    ],
    availableDeviceTypes: [
        { id: 'builtin-compressor', name: 'Compressor' },
        { id: 'builtin-reverb', name: 'Reverb' },
    ],
};

function roleItem(
    name: string,
    arguments_: Record<string, unknown>,
    selector: Omit<NonNullable<CompiledItem['selector']>, 'quantity'>,
    exactly: number
): CompiledItem {
    return {
        id: `${name}-role-selection`,
        name,
        arguments: arguments_,
        selector: { ...selector, quantity: { unit: 'targets', exactly } },
    };
}

function turnDown(match: Record<string, string>, exactly: number): CompiledItem {
    return roleItem(
        'setTrackGain',
        { deltaDb: -3 },
        { targetArgument: 'trackId', entity: 'track', match: { all: [match] } },
        exactly
    );
}

describe('role, kind and device-type selections ground as the compiler resolves them', () => {
    it.each([
        ['turn down the lead vocal by 3 dB', { role: 'lead vocal' }, [leadVox.id]],
        ['turn down the kick by 3 dB', { role: 'kick' }, [kickIn.id]],
        ['turn down the bass by 3 dB', { roleFamily: 'bass' }, [bassDi.id]],
        ['turn down both guitars by 3 dB', { roleFamily: 'guitar' }, [gtrLeft.id, gtrRight.id]],
        ['turn down all guitars by 3 dB', { roleFamily: 'guitar' }, [gtrLeft.id, gtrRight.id]],
        ['turn down the guitars by 3 dB', { roleFamily: 'guitar' }, [gtrLeft.id, gtrRight.id]],
        ['turn down the vocals by 3 dB', { roleFamily: 'vocal' }, [leadVox.id, backingVoxOne.id, backingVoxTwo.id]],
        ['turn down the drums by 3 dB', { roleFamily: 'drums' }, [kickIn.id, snareTop.id]],
        [
            'turn down the three vocal tracks by 3 dB',
            { roleFamily: 'vocal' },
            [leadVox.id, backingVoxOne.id, backingVoxTwo.id],
        ],
    ])('grounds "%s"', (prompt, match, expected) => {
        const result = compileAndBridge(prompt, [turnDown(match, expected.length)], [], roleContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });

    it('grounds every bus a request for all aux tracks selects', () => {
        const result = compileAndBridge(
            'mute all aux tracks',
            [
                roleItem(
                    'muteTrack',
                    { muted: true },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'bus' } },
                    2
                ),
            ],
            [],
            roleContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([auxVerb.id, auxDelay.id]);
    });

    it('grounds every compressor a request for all the compressors selects', () => {
        const result = compileAndBridge(
            'bypass all the compressors',
            [
                roleItem(
                    'bypassDevice',
                    { bypassed: true },
                    { targetArgument: 'deviceId', entity: 'device', where: { type: 'builtin-compressor' } },
                    2
                ),
            ],
            [],
            roleContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual(['device-lead-vox-compressor', 'device-bv-1-compressor']);
    });

    it('grounds the reverbs a request selects on the vocal tracks', () => {
        const result = compileAndBridge(
            'bypass the reverbs on the vocals',
            [
                roleItem(
                    'bypassDevice',
                    { bypassed: true },
                    {
                        targetArgument: 'deviceId',
                        entity: 'device',
                        where: { type: 'builtin-reverb' },
                        match: { all: [{ roleFamily: 'vocal' }] },
                    },
                    2
                ),
            ],
            [],
            roleContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual(['device-lead-vox-reverb', 'device-bv-1-reverb']);
    });
});

function authorityRefusals(result: ReturnType<typeof compileAndBridge>) {
    return result.rejections.filter((rejection) => rejection.reason.startsWith('Compiled target'));
}

describe('supported named prohibitions protect rather than state their object', () => {
    const prompts = ["set Vocals volume to 75% but don't touch Keys", 'set Vocals volume to 75% without touching Keys'];

    it.each(prompts)('refuses the protected Keys selector in "%s"', (prompt) => {
        const result = compileMix(prompt, [trackItem('setTrackGain', mixKeys, { gain: 0.75 })]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: PROTECTED_TRACK }]);
    });

    it.each(prompts)('retains permitted mixed Vocals in "%s" while refusing the executable batch', (prompt) => {
        const compilerEvidence = compileEvidence(
            prompt,
            [trackItem('setTrackGain', mixVocals, { gain: 0.75 }), trackItem('setTrackGain', mixKeys, { gain: 0.75 })],
            [],
            mixContext
        );
        const mixed = bridgeGroundedLlmToolCalls({
            calls: compilerEvidence.commands,
            compilerEvidence,
            context: mixContext,
            prompt,
            projectRevision: REVISION,
        });
        expect(targetsOf(mixed)).toEqual([mixVocals.id]);
        expect(mixed.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: PROTECTED_TRACK }]);
        expect(
            groundCompiledCommandBatch({
                toolCalls: compilerEvidence.commands,
                compilerEvidence,
                context: mixContext,
                prompt,
                projectRevision: REVISION,
                workflowCapabilityId: undefined,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
            })
        ).toMatchObject({
            status: 'rejected',
            rejectionReason: `Provider action rejected: setTrackGain: ${PROTECTED_TRACK}`,
        });
    });

    it('refuses the Keys selector the request skips', () => {
        const result = compileMix('set Vocals volume to 75%, skip Keys', [
            trackItem('setTrackGain', mixKeys, { gain: 0.75 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: PROTECTED_TRACK }]);
    });

    it.each([
        "set Vocals volume to 75% but don't touch Keys",
        'set Vocals volume to 75% without touching Keys',
        'set Vocals volume to 75%, skip Keys',
        'set Vocals volume to 75%, Keys unchanged',
        'turn Vocals down 3 dB to make room for Keys',
        'turn Vocals down 3 dB relative to Keys',
        'turn Vocals down 3 dB because Keys is too loud',
        'turn Vocals down 3 dB like Keys',
        'turn Vocals down 3 dB compared to Keys',
        'turn Vocals down 3 dB compared to the Keys',
        'turn Vocals down 3 dB compared with Keys',
        'turn Vocals down 3 dB compared with the Keys',
        'turn Vocals down 3 dB like Keys in the mix',
        'turn Vocals down 3 dB so the Keys sit better',
        'turn Vocals down 3 dB so the Keys track sits better',
        'turn Vocals down 3 dB like the Keys track',
    ])('grounds the named Vocals selector in "%s"', (prompt) => {
        const value = prompt.startsWith('set') ? { gain: 0.75 } : { deltaDb: -3 };
        const result = compileMix(prompt, [trackItem('setTrackGain', mixVocals, value)]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id]);
    });

    it.each([
        'turn Vocals down 3 dB like Keys on the send',
        'turn Vocals down 3 dB like Keys panned hard left',
        'turn Vocals down 3 dB relative to Keys at -12 dB',
        'turn Vocals down 3 dB so the Keys',
    ])('refuses the named Vocals selector in "%s", whose words after Keys name more than Keys', (prompt) => {
        const result = compileMix(prompt, [trackItem('setTrackGain', mixVocals, { deltaDb: -3 })]);

        expect(targetsOf(result)).toEqual([]);
    });

    it('refuses the named Vocals selector compared against nothing the project holds', () => {
        const result = compileMix('turn Vocals down 3 dB like the snare', [
            trackItem('setTrackGain', mixVocals, { deltaDb: -3 }),
        ]);

        expect(targetsOf(result)).toEqual([]);
    });

    it('grounds a named source routed to a bus whose name holds another bus name', () => {
        const plateReverb = createTrack({ id: 'track-mix-plate-reverb', name: 'Plate Reverb', kind: 'bus' });
        const result = compileAndBridge(
            'route Vocals to Plate Reverb',
            [trackItem('setTrackOutput', mixVocals, { outputId: plateReverb.id })],
            [],
            { ...mixContext, tracks: [...mixContext.tracks, plateReverb] }
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.payload)).toEqual([
            expect.objectContaining({ trackId: mixVocals.id, outputId: plateReverb.id }),
        ]);
    });
});

const guitarRhythm = createTrack({ id: 'track-fragment-guitar-rhythm', name: 'Guitar Rhythm' });
const guitarLead = createTrack({ id: 'track-fragment-guitar-lead', name: 'Guitar Lead' });
const warmPad = createTrack({ id: 'track-fragment-warm-pad', name: 'Warm Pad', kind: 'midi' });
const darkPad = createTrack({ id: 'track-fragment-dark-pad', name: 'Dark Pad', kind: 'midi' });
const gtrL = createTrack({ id: 'track-fragment-gtr-l', name: 'Gtr L' });
const fragmentContext: ProjectContext = {
    ...projectContext,
    tracks: [guitarRhythm, guitarLead, warmPad, darkPad, gtrL, master],
};

function nameFragmentItem(fragment: string, count: number): CompiledItem {
    return {
        id: `turn-down-${fragment}`,
        name: 'setTrackGain',
        arguments: { deltaDb: -3 },
        selector: {
            targetArgument: 'trackId',
            entity: 'track',
            match: { all: [{ nameIncludes: fragment }] },
            quantity: { unit: 'targets', exactly: count },
        },
    };
}

describe('a name fragment stated inside any word of the request picks its targets', () => {
    it.each([
        ['turn down the guitars by 3 dB', 'guitar', [guitarRhythm.id, guitarLead.id]],
        ['turn down the pads by 3 dB', 'pad', [warmPad.id, darkPad.id]],
        ['turn down Gtr L by 3 dB', 'gtr', [gtrL.id]],
    ])('grounds "%s"', (prompt, fragment, expected) => {
        const result = compileAndBridge(prompt, [nameFragmentItem(fragment, expected.length)], [], fragmentContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });
});

describe('a selection reference states the name a selector picks the selected track by', () => {
    it.each(['add a compressor to this track', 'add a compressor to the selected track', 'add a compressor to it'])(
        'grounds a Keys name selector for "%s" with Keys selected',
        (prompt) => {
            const result = compileAndBridge(prompt, [addDeviceItem(mixKeys, 'builtin-compressor')], [], {
                ...mixContext,
                selectedTrackId: mixKeys.id,
            });

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result)).toEqual([mixKeys.id]);
        }
    );
});

describe('a selection reference states only the track that is selected', () => {
    it('refuses a Keys name selector for "add a compressor to it" with Vocals selected', () => {
        const result = compileAndBridge('add a compressor to it', [addDeviceItem(mixKeys, 'builtin-compressor')], [], {
            ...mixContext,
            selectedTrackId: mixVocals.id,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'addDevice', reason: UNAUTHORIZED_TRACK });
    });
});

describe('literal targets are taken as the compiler resolved them', () => {
    it.each([
        ['route Vocals to the reverb', 'setTrackOutput', { outputId: mixReverbBus.id }],
        ['route Keys to the main out', 'setTrackOutput', { outputId: master.id }],
    ] as const)('grounds "%s"', (prompt, name, arguments_) => {
        const track = prompt.includes('Keys') ? mixKeys : mixVocals;
        const result = compileMix(prompt, [trackItem(name, track, arguments_)]);

        expect(authorityRefusals(result)).toEqual([]);
    });

    it('grounds "send Vocals to the plate"', () => {
        const plate = createTrack({ id: 'track-mix-plate', name: 'Plate', kind: 'bus' });
        const result = compileAndBridge(
            'send Vocals to the plate',
            [trackItem('addSend', mixVocals, { busId: plate.id })],
            [],
            { ...mixContext, tracks: [...mixContext.tracks, plate] }
        );

        expect(authorityRefusals(result)).toEqual([]);
    });
});

const renameKick = createTrack({ id: 'track-rename-kick', name: 'Kick' });
const renameSnare = createTrack({ id: 'track-rename-snare', name: 'Snare' });
const renameMoog = createTrack({ id: 'track-rename-moog', name: 'Moog', kind: 'midi' });
const renameBass = createTrack({ id: 'track-rename-bass', name: 'Bass' });
const trackRenameContext: ProjectContext = {
    ...projectContext,
    tracks: [renameKick, renameSnare, renameMoog, renameBass, master],
};

describe('a compiled rename reads its target apart from the name it writes', () => {
    it.each([
        ['Rename Kick to Bass Drum', renameKick, 'Bass Drum'],
        ['Rename Snare to Kick Snare', renameSnare, 'Kick Snare'],
        ['Rename Moog to Bass Synth', renameMoog, 'Bass Synth'],
        ['Rename Kick to Kick In', renameKick, 'Kick In'],
    ])('grounds "%s"', (prompt, track, name) => {
        const result = compileAndBridge(prompt, [trackItem('renameTrack', track, { name })], [], trackRenameContext);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'renameTrack', payload: { trackId: track.id, name } }]);
    });

    it('refuses a rename of a track the request names only inside the new name', () => {
        const result = compileAndBridge(
            'Rename Kick to Bass Drum',
            [trackItem('renameTrack', renameBass, { name: 'Bass Drum' })],
            [],
            trackRenameContext
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'renameTrack', reason: UNAUTHORIZED_TRACK });
    });
});

describe('role-family selections worded in the singular or by another name ground as on main', () => {
    it.each([
        ['turn down the drum tracks by 3 dB', { roleFamily: 'drums' }, [kickIn.id, snareTop.id]],
        ['turn down the drum kit by 3 dB', { roleFamily: 'drums' }, [kickIn.id, snareTop.id]],
    ])('grounds "%s"', (prompt, match, expected) => {
        const result = compileAndBridge(prompt, [turnDown(match, expected.length)], [], roleContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });

    it.each([
        ['turn down the vox by 3 dB', { roleFamily: 'vocal' }, [leadVox.id, backingVoxOne.id, backingVoxTwo.id]],
        ['turn down the synths by 3 dB', { roleFamily: 'keys' }, [moogLead.id, rhodes.id]],
        ['turn down the keyboards by 3 dB', { roleFamily: 'keys' }, [moogLead.id, rhodes.id]],
    ])('grounds "%s" as the role-family selection the compiler resolved', (prompt, match, expected) => {
        const result = compileAndBridge(prompt, [turnDown(match, expected.length)], [], roleContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });
});

const mutedDrums = { ...drums, muted: true };
const mutedBass = { ...bass, muted: true };
const mutedContext: ProjectContext = {
    ...projectContext,
    tracks: [vocals, keys, mutedDrums, mutedBass, master],
};
const unmasteredContext: ProjectContext = { ...projectContext, tracks: [vocals, keys, drums, bass] };

function everyObjectItem(name: string, arguments_: Record<string, unknown>, entity: 'track' | 'device', count: number) {
    return roleItem(name, arguments_, { targetArgument: entity === 'track' ? 'trackId' : 'deviceId', entity }, count);
}

describe('selections that pick no object by name ground as the compiler resolves them', () => {
    it('grounds the muted tracks a request to unmute all muted tracks selects', () => {
        const result = compileAndBridge(
            'Unmute all muted tracks',
            [
                roleItem(
                    'muteTrack',
                    { muted: false },
                    { targetArgument: 'trackId', entity: 'track', condition: { field: 'muted', equals: true } },
                    2
                ),
            ],
            [],
            mutedContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mutedDrums.id, mutedBass.id]);
    });

    it.each([
        ['Mute all tracks', 'muteTrack', { muted: true }],
        ['Set the volume of every track to -6 dB', 'setTrackGain', { gainDb: -6 }],
    ])('grounds every track for "%s"', (prompt, name, arguments_) => {
        const result = compileAndBridge(prompt, [everyObjectItem(name, arguments_, 'track', 4)], [], unmasteredContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([vocals.id, keys.id, drums.id, bass.id]);
    });

    it.each(['Bypass all the effects', 'Bypass every device'])('grounds every device for "%s"', (prompt) => {
        const result = compileMix(prompt, [everyObjectItem('bypassDevice', { bypassed: true }, 'device', 3)]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id, mixVocalsCompressor.id, mixKeysEq.id]);
    });

    it('grounds every track a request to unmute all tracks selects', () => {
        const result = compileAndBridge(
            'Unmute all tracks',
            [everyObjectItem('muteTrack', { muted: false }, 'track', 4)],
            [],
            unmasteredContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([vocals.id, keys.id, drums.id, bass.id]);
    });

    it('grounds the instrument tracks a request to mute them selects by kind', () => {
        const result = compileAndBridge(
            'Mute all instrument tracks',
            [
                roleItem(
                    'muteTrack',
                    { muted: true },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                    1
                ),
            ],
            [],
            unmasteredContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([keys.id]);
    });

    it('grounds a named track beside the tracks a role selects', () => {
        const namedVocals = roleTrack('track-guitar-pair-vocals', 'Vocals', 'lead vocal');
        const guitarPairContext: ProjectContext = {
            ...projectContext,
            tracks: [namedVocals, gtrLeft, gtrRight, master],
        };
        const result = compileAndBridge(
            'turn Vocals down 3 dB and turn the guitars down 3 dB',
            [trackItem('setTrackGain', namedVocals, { deltaDb: -3 }), turnDown({ roleFamily: 'guitar' }, 2)],
            [],
            guitarPairContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([namedVocals.id, gtrLeft.id, gtrRight.id]);
    });
});

describe('a selector on a track stands on the request selecting that track', () => {
    it.each(['Bypass all devices on the selected track', 'Bypass all devices on this track'])(
        'grounds the selected track\'s devices for "%s"',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [
                    roleItem(
                        'bypassDevice',
                        { bypassed: true },
                        { targetArgument: 'deviceId', entity: 'device', where: { trackId: mixVocals.id } },
                        2
                    ),
                ],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id, mixVocalsCompressor.id]);
        }
    );
});

const coRenameKeys = createTrack({ id: 'track-co-keys', name: 'Keys', kind: 'midi' });
const coRenameVocals = createTrack({ id: 'track-co-vocals', name: 'Vocals' });
const coRenamePiano = createTrack({ id: 'track-co-piano', name: 'Piano', kind: 'midi' });
const coRenameContext: ProjectContext = {
    ...projectContext,
    tracks: [coRenameKeys, coRenameVocals, coRenamePiano, master],
};

describe('compiled renames in one clause read no written name as a target', () => {
    it.each([
        ['Rename Keys to Pads and Vocals to Piano Lead', [coRenameKeys, 'Pads'], [coRenameVocals, 'Piano Lead']],
        [
            'Rename Vocals to Lead Vocals and Keys to Piano Roll',
            [coRenameVocals, 'Lead Vocals'],
            [coRenameKeys, 'Piano Roll'],
        ],
    ] as const)(
        'refuses neither rename target in "%s"',
        (prompt, [firstTrack, firstName], [secondTrack, secondName]) => {
            const result = compileAndBridge(
                prompt,
                [
                    trackItem('renameTrack', firstTrack, { name: firstName }),
                    trackItem('renameTrack', secondTrack, { name: secondName }),
                ],
                [],
                coRenameContext
            );

            // The other rename's written name ("Piano Lead", "Piano Roll") is not read as naming the
            // Piano track, so no target is refused. The second rename's value is refused by the existing
            // value check on the compiled route, which refuses it on main too; that is not a target decision.
            expect(result.rejections.filter((rejection) => rejection.reason.includes('trackId'))).toEqual([]);
            expect(result.actions).toContainEqual({
                type: 'renameTrack',
                payload: { trackId: firstTrack.id, name: firstName },
            });
        }
    );
});

describe('a name written by another rename in the batch picks no target', () => {
    it("refuses a rename of a track the request names only inside the other rename's new name", () => {
        const result = compileAndBridge(
            'Rename Keys to Piano Lead and Vocals to Pads',
            [
                trackItem('renameTrack', coRenameKeys, { name: 'Piano Lead' }),
                trackItem('renameTrack', coRenamePiano, { name: 'Pads' }),
            ],
            [],
            coRenameContext
        );

        expect(result.actions).not.toContainEqual(
            expect.objectContaining({ payload: expect.objectContaining({ trackId: coRenamePiano.id }) })
        );
        expect(result.rejections).toContainEqual({ index: 1, name: 'renameTrack', reason: UNAUTHORIZED_TRACK });
    });
});

describe('a role selection worded by a two-word name grounds as on main', () => {
    it('grounds the backing vocals a request for the background vocals selects', () => {
        const result = compileAndBridge(
            'turn down the background vocals by 3 dB',
            [turnDown({ role: 'backing vocal' }, 2)],
            [],
            roleContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([backingVoxOne.id, backingVoxTwo.id]);
    });
});

function payloadTargets(result: ReturnType<typeof compileAndBridge>) {
    return result.actions.map((action) => {
        const payload = action.payload as Record<string, unknown>;
        return payload.deviceId ?? payload.trackId;
    });
}

describe('a later instruction picks by a name an earlier one in the request states', () => {
    it.each([
        [
            'turn Vocals down 3 dB and pan it 20% left',
            [trackItem('setTrackGain', mixVocals, { deltaDb: -3 }), trackItem('setTrackPan', mixVocals, { pan: -20 })],
            [mixVocals.id, mixVocals.id],
        ],
        [
            'turn Vocals down 3 dB and bypass its EQ',
            [trackItem('setTrackGain', mixVocals, { deltaDb: -3 }), bypassItem(mixVocalsEq, mixVocals.id)],
            [mixVocals.id, mixVocalsEq.id],
        ],
        [
            'mute Vocals and bypass the EQ on it',
            [trackItem('muteTrack', mixVocals, { muted: true }), bypassItem(mixVocalsEq, mixVocals.id)],
            [mixVocals.id, mixVocalsEq.id],
        ],
        [
            'Turn Vocals down 3 dB. Then bypass the EQ on that track.',
            [trackItem('setTrackGain', mixVocals, { deltaDb: -3 }), bypassItem(mixVocalsEq, mixVocals.id)],
            [mixVocals.id, mixVocalsEq.id],
        ],
        [
            'Take the Vocals track and add a compressor to it',
            [addDeviceItem(mixVocals, 'builtin-compressor')],
            [mixVocals.id],
        ],
        ['Select Vocals. Add a compressor to it.', [addDeviceItem(mixVocals, 'builtin-compressor')], [mixVocals.id]],
    ])('grounds "%s"', (prompt, items, expected) => {
        const result = compileMix(prompt, items);

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual(expected);
    });
});

describe('an owner-track pick answers to a request that names or selects a track', () => {
    it('grounds the only EQ a request that names no track bypasses', () => {
        const result = compileAndBridge('bypass the EQ', [bypassItem(vocalsEq, vocals.id)], [], {
            ...projectContext,
            tracks: [vocals, drums, bass, master],
        });

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([vocalsEq.id]);
    });

    it('grounds the EQ of a track the request describes without stating a track name', () => {
        const result = compileMix('bypass the EQ of the vocal track', [bypassItem(mixVocalsEq, mixVocals.id)]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id]);
    });

    it('grounds the owner track a numeric-only instruction states', () => {
        const result = compileMix('Bypass the EQ on track 2.', [bypassItem(mixKeysEq, mixKeys.id)]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([mixKeysEq.id]);
    });

    it('refuses a device owned by a different track than the numeric instruction states', () => {
        const result = compileMix('Bypass the EQ on track 2.', [bypassItem(mixVocalsEq, mixVocals.id)]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it('grounds the numeric owner beside a different track named by another instruction', () => {
        const result = compileMix('Mute Vocals. Bypass the EQ on track 2.', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            bypassItem(mixKeysEq, mixKeys.id),
        ]);

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([mixVocals.id, mixKeysEq.id]);
    });

    it('refuses the track named by another instruction when the numeric owner differs', () => {
        const result = compileMix('Mute Vocals. Bypass the EQ on track 2.', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            bypassItem(mixVocalsEq, mixVocals.id),
        ]);

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it.each(['99', '0', '1.5'])('refuses name fallback for the unresolved numeric owner track %s', (position) => {
        const result = compileMix(`Mute Vocals. Bypass the EQ on track ${position}.`, [
            trackItem('muteTrack', mixVocals, { muted: true }),
            bypassItem(mixVocalsEq, mixVocals.id),
        ]);

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it.each(['2nd', '99th'])('refuses name fallback for the numeric ordinal owner "the %s track"', (ordinal) => {
        const result = compileMix(`Mute Vocals. Bypass the EQ on the ${ordinal} track.`, [
            trackItem('muteTrack', mixVocals, { muted: true }),
            bypassItem(mixVocalsEq, mixVocals.id),
        ]);

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it('refuses "Bypass the EQ on Vocals and do not mute track 2." for the Keys EQ', () => {
        const result = compileMix('Bypass the EQ on Vocals and do not mute track 2.', [
            bypassItem(mixKeysEq, mixKeys.id),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it('grounds "Bypass the EQ on Vocals and do not mute track 2." for the Vocals EQ', () => {
        const result = compileMix('Bypass the EQ on Vocals and do not mute track 2.', [
            bypassItem(mixVocalsEq, mixVocals.id),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id]);
    });

    it('refuses "Bypass the EQ on track #99." without selection', () => {
        const result = compileMix('Bypass the EQ on track #99.', [bypassItem(mixVocalsEq, mixVocals.id)]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it.each([
        'Bypass the EQ on track 99.',
        'Bypass the EQ on track 1.5.',
        'Bypass the EQ on track 99 so it sounds better.',
        'Bypass the EQ on track #99.',
        'Bypass the EQ on #99 so it sounds better.',
    ])('refuses selection fallback for "%s" when Vocals is selected', (prompt) => {
        const result = compileAndBridge(prompt, [bypassItem(mixVocalsEq, mixVocals.id)], [], {
            ...mixContext,
            selectedTrackId: mixVocals.id,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it('refuses selection fallback for "Mute Keys. Bypass the EQ on track 99." when Vocals is selected', () => {
        const result = compileAndBridge(
            'Mute Keys. Bypass the EQ on track 99.',
            [trackItem('muteTrack', mixKeys, { muted: true }), bypassItem(mixVocalsEq, mixVocals.id)],
            [],
            { ...mixContext, selectedTrackId: mixVocals.id }
        );

        expect(payloadTargets(result)).toEqual([mixKeys.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it('refuses devices off the selected track a request bypasses on the selected track', () => {
        const result = compileAndBridge(
            'Bypass all devices on the selected track',
            [
                roleItem(
                    'bypassDevice',
                    { bypassed: true },
                    { targetArgument: 'deviceId', entity: 'device', where: { trackId: mixKeys.id } },
                    1
                ),
            ],
            [],
            { ...mixContext, selectedTrackId: mixVocals.id }
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({
            index: 0,
            name: 'bypassDevice',
            reason: 'Compiled target deviceId is not authorized by the user request',
        });
    });
});

describe('an instruction naming no track takes no selected owner once another instruction names one', () => {
    const vocalsSelected: ProjectContext = { ...mixContext, selectedTrackId: mixVocals.id };

    it.each(['Mute Keys. Bypass the EQ.', 'Mute track 2. Bypass the EQ.', 'Mute Keys and bypass the EQ.'])(
        'refuses the selected Vocals EQ and mutes Keys for "%s"',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [trackItem('muteTrack', mixKeys, { muted: true }), bypassItem(mixVocalsEq, mixVocals.id)],
                [],
                vocalsSelected
            );

            expect(payloadTargets(result)).toEqual([mixKeys.id]);
            expect(result.rejections).toEqual([
                {
                    index: 1,
                    name: 'bypassDevice',
                    reason: 'Compiled target deviceId is not authorized by the user request',
                },
            ]);
        }
    );

    it('grounds the selected Vocals EQ for "Bypass the EQ."', () => {
        const result = compileAndBridge('Bypass the EQ.', [bypassItem(mixVocalsEq, mixVocals.id)], [], vocalsSelected);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id]);
    });

    it('mutes Keys and grounds the selected Keys EQ for "Mute Keys. Bypass the EQ on track 2."', () => {
        const result = compileAndBridge(
            'Mute Keys. Bypass the EQ on track 2.',
            [trackItem('muteTrack', mixKeys, { muted: true }), bypassItem(mixKeysEq, mixKeys.id)],
            [],
            { ...mixContext, selectedTrackId: mixKeys.id }
        );

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([mixKeys.id, mixKeysEq.id]);
    });

    describe('through a name fragment pick', () => {
        const namedKeysEq = { ...mixKeysEq, name: 'EQ' };
        const fragmentContext: ProjectContext = {
            ...mixContext,
            tracks: mixContext.tracks.map((track) =>
                track.id === mixKeys.id ? { ...mixKeys, devices: [namedKeysEq] } : track
            ),
            selectedTrackId: mixKeys.id,
        };
        const items = [trackItem('muteTrack', mixKeys, { muted: true }), bypassEqsItem([{ nameIncludes: 'EQ' }], 1)];

        it('mutes Keys and grounds the Keys EQ for "Mute Keys. Bypass the EQ on track 2."', () => {
            const result = compileAndBridge('Mute Keys. Bypass the EQ on track 2.', items, [], fragmentContext);

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixKeys.id, namedKeysEq.id]);
        });

        it('refuses the Keys EQ and mutes Keys for "Mute Keys. Bypass the EQ."', () => {
            const result = compileAndBridge('Mute Keys. Bypass the EQ.', items, [], fragmentContext);

            expect(payloadTargets(result)).toEqual([mixKeys.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });

        it.each(['99', '1.5'])(
            'refuses the Keys EQ and mutes Keys for "Mute Keys. Bypass the EQ on track %s."',
            (position) => {
                const result = compileAndBridge(
                    `Mute Keys. Bypass the EQ on track ${position}.`,
                    items,
                    [],
                    fragmentContext
                );

                expect(payloadTargets(result)).toEqual([mixKeys.id]);
                expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
            }
        );

        it('refuses the Keys EQ for "Bypass the EQ on track 99."', () => {
            const result = compileAndBridge(
                'Bypass the EQ on track 99.',
                [bypassEqsItem([{ nameIncludes: 'EQ' }], 1)],
                [],
                fragmentContext
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });

        it('grounds named and numeric owners while refusing other EQs in "Bypass the EQ on Vocals and track 2."', () => {
            const namedVocalsEq = { ...mixVocalsEq, name: 'EQ' };
            const namedDrumsEq = { id: 'device-mix-drums-eq', type: 'builtin-eq', bypassed: false, name: 'EQ' };
            const multiEqContext: ProjectContext = {
                ...mixContext,
                tracks: mixContext.tracks.map((track) => {
                    if (track.id === mixVocals.id) {
                        return { ...mixVocals, devices: [namedVocalsEq] };
                    }
                    if (track.id === mixKeys.id) {
                        return { ...mixKeys, devices: [namedKeysEq] };
                    }
                    if (track.id === mixDrums.id) {
                        return { ...mixDrums, devices: [namedDrumsEq] };
                    }
                    return track;
                }),
            };

            const result = compileAndBridge(
                'Bypass the EQ on Vocals and track 2.',
                [bypassEqsItem([{ nameIncludes: 'EQ' }], 3)],
                [],
                multiEqContext
            );

            expect(targetsOf(result, 'deviceId')).toEqual([namedVocalsEq.id, namedKeysEq.id]);
            expect(result.rejections).toEqual([{ index: 2, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });
    });

    it('refuses the selected Vocals EQ and mutes Keys for "Mute Keys. Bypass the EQ on the first track."', () => {
        const result = compileAndBridge(
            'Mute Keys. Bypass the EQ on the first track.',
            [trackItem('muteTrack', mixKeys, { muted: true }), bypassItem(mixVocalsEq, mixVocals.id)],
            [],
            vocalsSelected
        );

        expect(payloadTargets(result)).toEqual([mixKeys.id]);
        expect(result.rejections).toEqual([
            {
                index: 1,
                name: 'bypassDevice',
                reason: 'Compiled target deviceId is not authorized by the user request',
            },
        ]);
    });

    it('mutes Keys and grounds the Vocals EQ that track 1 states', () => {
        const result = compileAndBridge(
            'Mute Keys. Bypass the EQ on track 1.',
            [trackItem('muteTrack', mixKeys, { muted: true }), bypassItem(mixVocalsEq, mixVocals.id)],
            [],
            vocalsSelected
        );

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([mixKeys.id, mixVocalsEq.id]);
    });
});

describe('compiled mute and solo targets read every stated numeric track position', () => {
    it('mutes both tracks in "Mute track 1 and track 2."', () => {
        const result = compileMix('Mute track 1 and track 2.', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            trackItem('muteTrack', mixKeys, { muted: true }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([mixVocals.id, mixKeys.id]);
    });

    it.each([
        ['Mute tracks 1 and 2.', 'muteTrack', { muted: true }, [mixVocals, mixKeys]],
        ['Solo tracks 1 and 2.', 'soloTrack', { soloed: true }, [mixVocals, mixKeys]],
        ['Mute tracks 1, 2, and 3.', 'muteTrack', { muted: true }, [mixVocals, mixKeys, mixDrums]],
    ] as const)('grounds every shared-list member in "%s"', (prompt, name, arguments_, tracks) => {
        const result = compileMix(
            prompt,
            tracks.map((track) => trackItem(name, track, arguments_))
        );

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual(tracks.map((track) => track.id));
    });

    it('refuses a target unstated by a shared numeric list', () => {
        const result = compileMix('Mute tracks 1 and 3.', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            trackItem('muteTrack', mixKeys, { muted: true }),
        ]);

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: UNGROUNDED_TRACK }]);
    });

    it('refuses authority from the integer prefix of a decimal position', () => {
        const result = compileMix('Mute track 1.5.', [trackItem('muteTrack', mixVocals, { muted: true })]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNGROUNDED_TRACK }]);
    });

    it('grounds both calls in "Mute track 1. Solo track 2."', () => {
        const result = compileMix('Mute track 1. Solo track 2.', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            trackItem('soloTrack', mixKeys, { soloed: true }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([mixVocals.id, mixKeys.id]);
    });

    it('does not let the first clause authorize the second call target', () => {
        const result = compileMix('Mute track 1. Solo track 2.', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            trackItem('soloTrack', mixVocals, { soloed: true }),
        ]);

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'soloTrack', reason: UNAUTHORIZED_TRACK }]);
    });

    it('does not let a numeric mute authorize a kind selector in another clause', () => {
        const result = compileMix('Mute track 2. Solo the audio track.', [
            trackItem('muteTrack', mixKeys, { muted: true }),
            roleItem(
                'soloTrack',
                { soloed: true },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                1
            ),
        ]);

        expect(payloadTargets(result)).toEqual([mixKeys.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'soloTrack', reason: UNGROUNDED_TRACK }]);
    });

    it('refuses a mute targeting a different numeric position', () => {
        const result = compileMix('Mute track 1.', [trackItem('muteTrack', mixKeys, { muted: true })]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNGROUNDED_TRACK }]);
    });

    it('does not leak a trailing non-command sentence with numeric track syntax into a non-name selector', () => {
        const result = compileMix('Solo Vocals. Track 2 is quiet.', [
            roleItem(
                'soloTrack',
                { soloed: true },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                1
            ),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'soloTrack', reason: MISMATCHED_TRACK }]);
    });

    it('keeps a quoted track name containing "and" isolated from an earlier numeric instruction', () => {
        const vocalsAndDrums = createTrack({ id: 'track-vocals-and-drums', name: 'Vocals and Drums' });
        const quotedContext: ProjectContext = {
            ...mixContext,
            tracks: [vocalsAndDrums, mixKeys, mixDrums, master],
        };
        const result = compileAndBridge(
            'Mute track 2. Solo "Vocals and Drums".',
            [
                trackItem('muteTrack', mixKeys, { muted: true }),
                roleItem(
                    'soloTrack',
                    { soloed: true },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                    1
                ),
            ],
            [],
            quotedContext
        );

        expect(payloadTargets(result)).toEqual([mixKeys.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'soloTrack', reason: MISMATCHED_TRACK }]);
    });

    it('still grounds both non-name role selectors in "Mute track 1 and track 2."', () => {
        const audioTrack = createTrack({ id: 'track-numeric-audio', name: 'Audio', kind: 'audio' });
        const midiTrack = createTrack({ id: 'track-numeric-midi', name: 'Midi', kind: 'midi' });
        const pairContext: ProjectContext = { ...mixContext, tracks: [audioTrack, midiTrack, master] };
        const result = compileAndBridge(
            'Mute track 1 and track 2.',
            [
                {
                    ...roleItem(
                        'muteTrack',
                        { muted: true },
                        { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                        1
                    ),
                    id: 'mute-track-1-audio',
                },
                {
                    ...roleItem(
                        'muteTrack',
                        { muted: true },
                        { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                        1
                    ),
                    id: 'mute-track-2-midi',
                },
            ],
            [],
            pairContext
        );

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([audioTrack.id, midiTrack.id]);
    });

    it.each([
        'Mute track 99 to match this track.',
        'Mute track 1.5 to match this track.',
        'Mute track 2 to match this track.',
        'Mute track #99 to match this track.',
        'Mute the 99th track to match this track.',
    ])('refuses selection fallback for "%s" when Vocals is selected', (prompt) => {
        const result = compileAndBridge(prompt, [trackItem('muteTrack', mixVocals, { muted: true })], [], {
            ...mixContext,
            selectedTrackId: mixVocals.id,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
    });

    it('still grounds a separate "Mute this track." sentence after an unresolved numeric sentence', () => {
        const result = compileAndBridge(
            'Mute track 99. Mute this track.',
            [trackItem('muteTrack', mixKeys, { muted: true }), trackItem('muteTrack', mixVocals, { muted: true })],
            [],
            { ...mixContext, selectedTrackId: mixVocals.id }
        );

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNGROUNDED_TRACK }]);
    });

    it.each(['Mute this track and do not mute track 2.', 'Mute this track. Track 2 is quiet.'])(
        'grounds selection on "%s" without false-positive numeric rejection',
        (prompt) => {
            const result = compileAndBridge(prompt, [trackItem('muteTrack', mixVocals, { muted: true })], [], {
                ...mixContext,
                selectedTrackId: mixVocals.id,
            });

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixVocals.id]);
        }
    );

    it('refuses negated numeric track clause on exact-name selector in "Mute Vocals and do not mute track 2."', () => {
        const result = compileMix('Mute Vocals and do not mute track 2.', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            trackItem('muteTrack', mixKeys, { muted: true }),
        ]);

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: MISMATCHED_TRACK }]);
    });

    it.each([
        'Mute track 99 to match this track.',
        'Mute track 1.5 to match this track.',
        'Mute track 2 to match this track.',
        'Mute track #99 to match this track.',
        'Mute the 99th track to match this track.',
    ])('refuses non-name selection fallback for "%s" when Vocals is selected', (prompt) => {
        const result = compileAndBridge(
            prompt,
            [
                roleItem(
                    'muteTrack',
                    { muted: true },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                    1
                ),
            ],
            [],
            { ...mixContext, tracks: [mixVocals, mixKeys, master], selectedTrackId: mixVocals.id }
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
    });

    it.each([
        'Mute the midi track because "track 2" is loud.',
        'Mute the midi track, not including track 2.',
        'Mute the midi track and do not mute track 2.',
    ])('does not treat quoted, restricted, or negated "track 2" in "%s" as numeric position authority', (prompt) => {
        const result = compileMix(prompt, [
            roleItem(
                'muteTrack',
                { muted: true },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                1
            ),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNGROUNDED_TRACK }]);
    });

    it('stops restriction blanking before a following positive numeric clause in "Mute the midi track, not including track 2 and solo track 2."', () => {
        const result = compileMix('Mute the midi track, not including track 2 and solo track 2.', [
            roleItem(
                'muteTrack',
                { muted: true },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                1
            ),
            roleItem(
                'soloTrack',
                { soloed: true },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                1
            ),
        ]);

        expect(payloadTargets(result)).toEqual([mixKeys.id]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNGROUNDED_TRACK }]);
    });

    it('stops same-sentence positive clause boundary in "Mute the midi track and solo track 2."', () => {
        const result = compileMix('Mute the midi track and solo track 2.', [
            roleItem(
                'muteTrack',
                { muted: true },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                1
            ),
            roleItem(
                'soloTrack',
                { soloed: true },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                1
            ),
        ]);

        expect(payloadTargets(result)).toEqual([mixKeys.id]);
        expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNGROUNDED_TRACK }]);
    });

    describe('a track literally named "Track 2" does not authorize index 2', () => {
        const namedTrack2 = createTrack({
            id: 'track-named-2',
            name: 'Track 2',
            devices: [{ id: 'device-named-2-eq', type: 'builtin-eq', bypassed: false }],
        });
        const named2Eq = namedTrack2.devices[0]!;
        const literalTrack2Context: ProjectContext = {
            ...mixContext,
            tracks: [mixVocals, mixKeys, namedTrack2, master],
        };

        it('refuses a midi role selector on index 2 for "Mute Track 2."', () => {
            const result = compileAndBridge(
                'Mute Track 2.',
                [
                    roleItem(
                        'muteTrack',
                        { muted: true },
                        { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                        1
                    ),
                ],
                [],
                literalTrack2Context
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: MISMATCHED_TRACK }]);
        });

        it('mutes the track literally named "Track 2" for "Mute Track 2."', () => {
            const result = compileAndBridge(
                'Mute Track 2.',
                [trackItem('muteTrack', namedTrack2, { muted: true })],
                [],
                literalTrack2Context
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([namedTrack2.id]);
        });

        it('refuses an owner-track EQ on index 2 for "Bypass the EQ on Track 2."', () => {
            const result = compileAndBridge(
                'Bypass the EQ on Track 2.',
                [bypassItem(mixKeysEq, mixKeys.id)],
                [],
                literalTrack2Context
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });

        it('grounds the EQ owned by the track literally named "Track 2"', () => {
            const result = compileAndBridge(
                'Bypass the EQ on Track 2.',
                [bypassItem(named2Eq, namedTrack2.id)],
                [],
                literalTrack2Context
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([named2Eq.id]);
        });
    });

    describe('numeric track exclusions, gapped negations, written values, and device-name non-positions', () => {
        it('refuses track 2 in "Mute tracks 1 and 2, not including track 2."', () => {
            const result = compileMix('Mute tracks 1 and 2, not including track 2.', [
                trackItem('muteTrack', mixVocals, { muted: true }),
                trackItem('muteTrack', mixKeys, { muted: true }),
            ]);

            expect(payloadTargets(result)).toEqual([mixVocals.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it('refuses track 2 in "Set the volume of every track to -6 dB, not including track 2."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB, not including track 2.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('refuses track 2 in "Mute tracks 1 and 2 and do not mute track 2."', () => {
            const result = compileMix('Mute tracks 1 and 2 and do not mute track 2.', [
                trackItem('muteTrack', mixVocals, { muted: true }),
                trackItem('muteTrack', mixKeys, { muted: true }),
            ]);

            expect(payloadTargets(result)).toEqual([mixVocals.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it('refuses track 2 EQ in "Bypass all EQs, not including track 2."', () => {
            const result = compileMix('Bypass all EQs, not including track 2.', [
                roleItem(
                    'bypassDevice',
                    { bypassed: true },
                    { targetArgument: 'deviceId', entity: 'device', where: { type: 'builtin-eq' } },
                    2
                ),
            ]);

            expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });

        it('does not let negated level change on track 2 block "Mute track 2 and do not turn track 2 down."', () => {
            const result = compileMix('Mute track 2 and do not turn track 2 down.', [
                trackItem('muteTrack', mixKeys, { muted: true }),
            ]);

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixKeys.id]);
        });

        it('grounds selection in "Mute this track and do not turn track 2 down."', () => {
            const result = compileAndBridge(
                'Mute this track and do not turn track 2 down.',
                [trackItem('muteTrack', mixVocals, { muted: true })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixVocals.id]);
        });

        it.each([
            'Mute this track and do not turn the 2nd folder track down.',
            'Mute this track and do not set track 2 to -6 dB.',
        ])('recognizes gapped negated level clause in "%s"', (prompt) => {
            const result = compileAndBridge(prompt, [trackItem('muteTrack', mixVocals, { muted: true })], [], {
                ...mixContext,
                selectedTrackId: mixVocals.id,
            });

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixVocals.id]);
        });

        it('excludes Keys in "Set the volume of every track to -6 dB and do not turn Keys down."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not turn Keys down.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('does not let negated level change on Keys block "Mute Keys and do not turn Keys down."', () => {
            const result = compileMix('Mute Keys and do not turn Keys down.', [
                trackItem('muteTrack', mixKeys, { muted: true }),
            ]);

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixKeys.id]);
        });

        it('admits Vocals EQ and refuses Keys EQ in "Bypass the EQ on Vocals and do not turn track 2 down."', () => {
            const result = compileMix('Bypass the EQ on Vocals and do not turn track 2 down.', [
                bypassItem(mixVocalsEq, mixVocals.id),
                bypassItem(mixKeysEq, mixKeys.id),
            ]);

            expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });

        it.each(['Rename clip to Track 2.', 'Rename clip selected clip to Track 2.'])(
            'grounds selected clip in "%s"',
            (prompt) => {
                const result = compileAndBridge(
                    prompt,
                    [
                        {
                            id: 'rename-clip-track-2',
                            name: 'renameClip',
                            arguments: { name: 'Track 2' },
                            selector: {
                                targetArgument: 'clipId',
                                entity: 'clip',
                                where: { name: 'Bass Verse' },
                                quantity: { unit: 'targets', exactly: 1 },
                            },
                        },
                    ],
                    [],
                    renameContext
                );

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    { type: 'renameClip', payload: { clipId: 'clip-rename-verse', name: 'Track 2' } },
                ]);
            }
        );

        it('refuses unselected clip in "Rename clip selected clip to Track 2."', () => {
            const result = compileAndBridge(
                'Rename clip selected clip to Track 2.',
                [
                    {
                        id: 'rename-clip-unselected-lead',
                        name: 'renameClip',
                        arguments: { name: 'Track 2' },
                        selector: {
                            targetArgument: 'clipId',
                            entity: 'clip',
                            where: { name: 'Lead' },
                            quantity: { unit: 'targets', exactly: 1 },
                        },
                    },
                ],
                [],
                renameContext
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                {
                    index: 0,
                    name: 'renameClip',
                    reason: 'Provider target clipId does not match the uniquely grounded project reference',
                },
            ]);
        });

        it('grounds selected track in "Rename this track to Track 2."', () => {
            const result = compileAndBridge(
                'Rename this track to Track 2.',
                [trackItem('renameTrack', mixVocals, { name: 'Track 2' })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'renameTrack', payload: { trackId: mixVocals.id, name: 'Track 2' } },
            ]);
        });

        it('refuses Vocals selection fallback in "Rename track 2 to Track 2."', () => {
            const result = compileAndBridge(
                'Rename track 2 to Track 2.',
                [trackItem('renameTrack', mixVocals, { name: 'Track 2' })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'renameTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it('refuses muteTrack selection fallback while admitting renameTrack in "Mute track 2 to match this track. Rename Vocals to Track 2."', () => {
            const result = compileAndBridge(
                'Mute track 2 to match this track. Rename Vocals to Track 2.',
                [
                    trackItem('muteTrack', mixVocals, { muted: true }),
                    trackItem('renameTrack', mixVocals, { name: 'Track 2' }),
                ],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.actions).toEqual([
                { type: 'renameTrack', payload: { trackId: mixVocals.id, name: 'Track 2' } },
            ]);
            expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        const vocalsSynth = { id: 'device-mix-vocals-synth', type: 'builtin-synth', bypassed: false, name: 'Synth #1' };
        const synthVocals = createTrack({ id: 'track-synth-vocals', name: 'Vocals', devices: [vocalsSynth] });
        const synthKeys = createTrack({ id: 'track-synth-keys', name: 'Keys', kind: 'midi', devices: [] });
        const baseDeviceTypes = mixContext.availableDeviceTypes ?? [];
        const synthContext: ProjectContext = {
            ...mixContext,
            tracks: [synthVocals, synthKeys, master],
            availableDeviceTypes: [...baseDeviceTypes, { id: 'builtin-synth', name: 'Synth' }],
        };

        it('grounds a device literally named "Synth #1" in "Bypass Synth #1."', () => {
            const result = compileAndBridge(
                'Bypass Synth #1.',
                [bypassItem(vocalsSynth, synthVocals.id)],
                [],
                synthContext
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([vocalsSynth.id]);
        });

        it('grounds "Bypass Synth #1 on this track." when the owning track is selected', () => {
            const result = compileAndBridge(
                'Bypass Synth #1 on this track.',
                [bypassItem(vocalsSynth, synthVocals.id)],
                [],
                { ...synthContext, selectedTrackId: synthVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([vocalsSynth.id]);
        });

        it('refuses "Bypass Synth #1 on this track." when a different track is selected', () => {
            const result = compileAndBridge(
                'Bypass Synth #1 on this track.',
                [bypassItem(vocalsSynth, synthVocals.id)],
                [],
                { ...synthContext, selectedTrackId: synthKeys.id }
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });

        const keysPrefixSynth = {
            id: 'device-prefix-keys-synth',
            type: 'builtin-synth',
            bypassed: false,
            name: 'Synth #1',
        };
        const synthClip = {
            id: 'clip-prefix-synth',
            name: 'Synth',
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 8,
            noteCount: 0,
        };
        const vocalsWithSynthClipTrack: ProjectTrack = {
            ...createTrack({ id: 'track-prefix-vocals', name: 'Vocals', devices: [] }),
            clipCount: 1,
            clips: [synthClip],
        };
        const keysPrefixOwnedTrack = createTrack({
            id: 'track-prefix-keys',
            name: 'Keys',
            kind: 'midi',
            devices: [keysPrefixSynth],
        });
        const synthClipPrefixKeysContext: ProjectContext = {
            ...synthContext,
            tracks: [vocalsWithSynthClipTrack, keysPrefixOwnedTrack, master],
            selectedTrackId: keysPrefixOwnedTrack.id,
        };

        it('grounds "Bypass Synth #1." when Track 1 owns a clip named "Synth"', () => {
            const result = compileAndBridge(
                'Bypass Synth #1.',
                [bypassItem(keysPrefixSynth, keysPrefixOwnedTrack.id)],
                [],
                synthClipPrefixKeysContext
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([keysPrefixSynth.id]);
        });

        it('grounds "Bypass Synth #1 on this track." when Track 1 owns a clip named "Synth"', () => {
            const result = compileAndBridge(
                'Bypass Synth #1 on this track.',
                [bypassItem(keysPrefixSynth, keysPrefixOwnedTrack.id)],
                [],
                synthClipPrefixKeysContext
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([keysPrefixSynth.id]);
        });

        it('refuses "Bypass Synth #1 on this track." when Track 1 has clip "Synth" and owns "Synth #1" while Keys is selected', () => {
            const ownedPrefixSynth = {
                id: 'device-prefix-owned-synth',
                type: 'builtin-synth',
                bypassed: false,
                name: 'Synth #1',
            };
            const ownedPrefixTrack: ProjectTrack = {
                ...createTrack({
                    id: 'track-prefix-owned-synth',
                    name: 'Vocals',
                    devices: [ownedPrefixSynth],
                }),
                clipCount: 1,
                clips: [synthClip],
            };
            const keysUnownedTrack = createTrack({
                id: 'track-prefix-keys-unowned',
                name: 'Keys',
                kind: 'midi',
                devices: [],
            });
            const result = compileAndBridge(
                'Bypass Synth #1 on this track.',
                [bypassItem(ownedPrefixSynth, ownedPrefixTrack.id)],
                [],
                {
                    ...synthContext,
                    tracks: [ownedPrefixTrack, keysUnownedTrack, master],
                    selectedTrackId: keysUnownedTrack.id,
                }
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        });

        it('grounds "Mute this track with Synth #1." when Track 1 owns a clip named "Synth"', () => {
            const result = compileAndBridge(
                'Mute this track with Synth #1.',
                [trackItem('muteTrack', keysPrefixOwnedTrack, { muted: true })],
                [],
                synthClipPrefixKeysContext
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([keysPrefixOwnedTrack.id]);
        });

        it('refuses unselected Track 1 in "Mute this track with Synth #1." when Track 1 owns a clip named "Synth"', () => {
            const result = compileAndBridge(
                'Mute this track with Synth #1.',
                [trackItem('muteTrack', vocalsWithSynthClipTrack, { muted: true })],
                [],
                synthClipPrefixKeysContext
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                {
                    index: 0,
                    name: 'muteTrack',
                    reason: 'Provider target trackId does not match the uniquely grounded project reference',
                },
            ]);
        });

        it('grounds explicit track positions alongside "Synth #1" when Track 1 owns a clip named "Synth"', () => {
            const track2Result = compileAndBridge(
                'Mute track 2 with Synth #1.',
                [trackItem('muteTrack', keysPrefixOwnedTrack, { muted: true })],
                [],
                synthClipPrefixKeysContext
            );
            expect(track2Result.rejections).toEqual([]);
            expect(payloadTargets(track2Result)).toEqual([keysPrefixOwnedTrack.id]);

            const track1Result = compileAndBridge(
                'Mute track 1 with Synth #1.',
                [trackItem('muteTrack', vocalsWithSynthClipTrack, { muted: true })],
                [],
                synthClipPrefixKeysContext
            );
            expect(track1Result.rejections).toEqual([]);
            expect(payloadTargets(track1Result)).toEqual([vocalsWithSynthClipTrack.id]);

            const wrongTrackResult = compileAndBridge(
                'Mute track 1 with Synth #1.',
                [trackItem('muteTrack', keysPrefixOwnedTrack, { muted: true })],
                [],
                synthClipPrefixKeysContext
            );
            expect(wrongTrackResult.actions).toEqual([]);
            expect(wrongTrackResult.rejections).toEqual([
                { index: 0, name: 'muteTrack', reason: 'Target trackId is not grounded in the user request' },
            ]);
        });

        const keysWithSynthDevice = createTrack({
            id: 'track-rename-keys-synth',
            name: 'Keys',
            kind: 'midi',
            devices: [{ id: 'device-rename-keys-synth', type: 'builtin-synth', bypassed: false, name: 'Synth #1' }],
        });
        const renameSynthContext: ProjectContext = {
            ...synthContext,
            tracks: [mixVocals, keysWithSynthDevice, master],
            selectedTrackId: keysWithSynthDevice.id,
        };

        it('grounds "Rename this track to Synth, with Synth #1." without masking inside "Synth #1"', () => {
            const result = compileAndBridge(
                'Rename this track to Synth, with Synth #1.',
                [trackItem('renameTrack', keysWithSynthDevice, { name: 'Synth' })],
                [],
                renameSynthContext
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'renameTrack', payload: { trackId: keysWithSynthDevice.id, name: 'Synth' } },
            ]);
        });

        it('refuses unselected Vocals in "Rename this track to Synth, with Synth #1."', () => {
            const result = compileAndBridge(
                'Rename this track to Synth, with Synth #1.',
                [trackItem('renameTrack', mixVocals, { name: 'Synth' })],
                [],
                renameSynthContext
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'renameTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        const track1WithSynthDev = createTrack({
            id: 'track-short-dev-vocals',
            name: 'Vocals',
            devices: [{ id: 'device-short-synth', type: 'builtin-synth', bypassed: false, name: 'Synth' }],
        });
        const keysWithSynth1Clip: ProjectTrack = {
            ...createTrack({
                id: 'track-long-clip-keys',
                name: 'Keys',
                kind: 'midi',
                devices: [],
            }),
            clipCount: 1,
            clips: [{ id: 'clip-synth-1', name: 'Synth #1', type: 'audio', startBeat: 0, endBeat: 8, noteCount: 0 }],
        };
        const shortDeviceLongClipContext: ProjectContext = {
            ...synthContext,
            tracks: [track1WithSynthDev, keysWithSynth1Clip, master],
            selectedTrackId: keysWithSynth1Clip.id,
        };

        it('grounds "Mute this track with Synth #1." when device "Synth" is shorter than clip "Synth #1"', () => {
            const result = compileAndBridge(
                'Mute this track with Synth #1.',
                [trackItem('muteTrack', keysWithSynth1Clip, { muted: true })],
                [],
                shortDeviceLongClipContext
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([keysWithSynth1Clip.id]);
        });

        it('refuses unselected Track 1 in "Mute this track with Synth #1." when device "Synth" is shorter than clip "Synth #1"', () => {
            const result = compileAndBridge(
                'Mute this track with Synth #1.',
                [trackItem('muteTrack', track1WithSynthDev, { muted: true })],
                [],
                shortDeviceLongClipContext
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                {
                    index: 0,
                    name: 'muteTrack',
                    reason: 'Provider target trackId does not match the uniquely grounded project reference',
                },
            ]);
        });

        it('refuses selection fallback for "Mute the 2nd folder track to match this track."', () => {
            const result = compileAndBridge(
                'Mute the 2nd folder track to match this track.',
                [trackItem('muteTrack', mixVocals, { muted: true })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it('grounds specialized track capability in "Arm track 2."', () => {
            const result = compileMix('Arm track 2.', [trackItem('armTrack', mixKeys, { armed: true })]);

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixKeys.id]);
        });

        it('grounds specialized track capability in "Duplicate track 2."', () => {
            const result = compileMix('Duplicate track 2.', [trackItem('duplicateTrack', mixKeys, {})]);

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixKeys.id]);
        });

        it('refuses selection fallback for "Arm track 2 to match this track." when Vocals is selected', () => {
            const result = compileAndBridge(
                'Arm track 2 to match this track.',
                [trackItem('armTrack', mixVocals, { armed: true })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'armTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it('does not leak a later sentence restriction into "Solo track 2. Set the volume of every track to -6 dB, not including track 2."', () => {
            const result = compileAndBridge(
                'Solo track 2. Set the volume of every track to -6 dB, not including track 2.',
                [
                    trackItem('soloTrack', keys, { soloed: true }),
                    everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4),
                ],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([keys.id, vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 2, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('isolates an earlier restriction in "Set the volume of every track to -6 dB, not including track 2. Solo track 2."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB, not including track 2. Solo track 2.',
                [
                    everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4),
                    trackItem('soloTrack', keys, { soloed: true }),
                ],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id, keys.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('does not leak a later sentence negated action into "Solo track 2. Mute all tracks and do not solo track 2."', () => {
            const result = compileAndBridge(
                'Solo track 2. Mute all tracks and do not solo track 2.',
                [
                    trackItem('soloTrack', keys, { soloed: true }),
                    everyObjectItem('muteTrack', { muted: true }, 'track', 4),
                ],
                [],
                unmasteredContext
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([keys.id, vocals.id, keys.id, drums.id, bass.id]);
        });

        it('isolates an earlier sentence negated action in "Set the volume of every track to -6 dB and do not mute track 2. Mute track 2."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not mute track 2. Mute track 2.',
                [
                    everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4),
                    trackItem('muteTrack', keys, { muted: true }),
                ],
                [],
                unmasteredContext
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([vocals.id, keys.id, drums.id, bass.id, keys.id]);
        });

        it('isolates "do not mute track 2" in "Mute track 2. Set the volume of every track to -6 dB and do not mute track 2."', () => {
            const result = compileAndBridge(
                'Mute track 2. Set the volume of every track to -6 dB and do not mute track 2.',
                [
                    trackItem('muteTrack', keys, { muted: true }),
                    everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4),
                ],
                [],
                unmasteredContext
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([keys.id, vocals.id, keys.id, drums.id, bass.id]);
        });

        it('still refuses track 2 for same-sentence negation in "Mute all tracks and do not mute track 2."', () => {
            const result = compileAndBridge(
                'Mute all tracks and do not mute track 2.',
                [everyObjectItem('muteTrack', { muted: true }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it('applies a middle negation to the following clause in "Mute Vocals, do not mute track 2, and mute Keys."', () => {
            const result = compileMix('Mute Vocals, do not mute track 2, and mute Keys.', [
                trackItem('muteTrack', mixVocals, { muted: true }),
                trackItem('muteTrack', mixKeys, { muted: true }),
            ]);

            expect(payloadTargets(result)).toEqual([mixVocals.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it('stops a leading negation at the first matching positive clause in "Do not mute track 2, mute Vocals, and mute Keys."', () => {
            const result = compileMix('Do not mute track 2, mute Vocals, and mute Keys.', [
                trackItem('muteTrack', mixVocals, { muted: true }),
                trackItem('muteTrack', mixKeys, { muted: true }),
            ]);

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixVocals.id, mixKeys.id]);
        });

        it('applies a leading negation to the adjacent clause in "Do not mute track 2, mute all tracks."', () => {
            const result = compileAndBridge(
                'Do not mute track 2, mute all tracks.',
                [everyObjectItem('muteTrack', { muted: true }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
        });

        it.each(['track #2', '#2', 'the 2nd track'])('grounds "Bypass the EQ on %s."', (reference) => {
            const result = compileMix(`Bypass the EQ on ${reference}.`, [bypassItem(mixKeysEq, mixKeys.id)]);

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([mixKeysEq.id]);
        });

        it('grounds "Mute the 2nd track."', () => {
            const result = compileMix('Mute the 2nd track.', [trackItem('muteTrack', mixKeys, { muted: true })]);

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixKeys.id]);
        });

        it.each(['track #2', '#2', 'the 2nd track'])(
            'refuses track 2 in "Mute all tracks and do not mute %s."',
            (reference) => {
                const result = compileAndBridge(
                    `Mute all tracks and do not mute ${reference}.`,
                    [everyObjectItem('muteTrack', { muted: true }, 'track', 4)],
                    [],
                    unmasteredContext
                );

                expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id]);
                expect(result.rejections).toEqual([{ index: 1, name: 'muteTrack', reason: UNAUTHORIZED_TRACK }]);
            }
        );

        it('grounds selected track in "Rename this track to Track #2."', () => {
            const result = compileAndBridge(
                'Rename this track to Track #2.',
                [trackItem('renameTrack', mixVocals, { name: 'Track #2' })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'renameTrack', payload: { trackId: mixVocals.id, name: 'Track #2' } },
            ]);
        });

        it('does not let an earlier universal mute phrase authorize a later numeric selector in "Mute all tracks. Solo track 1."', () => {
            const result = compileAndBridge(
                'Mute all tracks. Solo track 1.',
                [
                    everyObjectItem('muteTrack', { muted: true }, 'track', 4),
                    roleItem(
                        'soloTrack',
                        { soloed: true },
                        { targetArgument: 'trackId', entity: 'track', where: { kind: 'midi' } },
                        1
                    ),
                ],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, keys.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 4, name: 'soloTrack', reason: UNGROUNDED_TRACK }]);
        });

        it('grounds level reduction with protection and separate solo in "Set the volume of every track to -6 dB, leaving Keys alone. Solo Drums."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB, leaving Keys alone. Solo Drums.',
                [
                    everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4),
                    trackItem('soloTrack', drums, { soloed: true }),
                ],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id, drums.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: PROTECTED_TRACK }]);
        });

        it('grounds universal mute and separate solo in "Mute all tracks. Solo track 2."', () => {
            const result = compileAndBridge(
                'Mute all tracks. Solo track 2.',
                [
                    everyObjectItem('muteTrack', { muted: true }, 'track', 4),
                    trackItem('soloTrack', keys, { soloed: true }),
                ],
                [],
                unmasteredContext
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([vocals.id, keys.id, drums.id, bass.id, keys.id]);
        });

        it('grounds selection in "Mute this track and do not turn tracks 2 and 3 down."', () => {
            const result = compileAndBridge(
                'Mute this track and do not turn tracks 2 and 3 down.',
                [trackItem('muteTrack', mixVocals, { muted: true })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixVocals.id]);
        });

        it('excludes tracks 2 and 3 in "Set the volume of every track to -6 dB and do not turn tracks 2 and 3 down."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not turn tracks 2 and 3 down.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, bass.id]);
            expect(result.rejections).toEqual([
                { index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
                { index: 2, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
            ]);
        });

        it('scopes per-action negations separately in "Mute all tracks and solo all tracks and do not mute track 2 and do not solo track 3."', () => {
            const result = compileAndBridge(
                'Mute all tracks and solo all tracks and do not mute track 2 and do not solo track 3.',
                [
                    everyObjectItem('muteTrack', { muted: true }, 'track', 4),
                    everyObjectItem('soloTrack', { soloed: true }, 'track', 4),
                ],
                [],
                unmasteredContext
            );

            expect(result.actions).toEqual([
                { type: 'muteTrack', payload: { trackId: vocals.id, muted: true } },
                { type: 'muteTrack', payload: { trackId: drums.id, muted: true } },
                { type: 'muteTrack', payload: { trackId: bass.id, muted: true } },
                { type: 'soloTrack', payload: { trackId: vocals.id, soloed: true } },
                { type: 'soloTrack', payload: { trackId: keys.id, soloed: true } },
                { type: 'soloTrack', payload: { trackId: bass.id, soloed: true } },
            ]);
            expect(result.rejections).toEqual([
                { index: 1, name: 'muteTrack', reason: UNAUTHORIZED_TRACK },
                { index: 6, name: 'soloTrack', reason: UNAUTHORIZED_TRACK },
            ]);
        });

        it('does not leak a sentence-initial restriction across a period in "Not including track 2, set the volume of every track to -6 dB. Solo track 2."', () => {
            const result = compileAndBridge(
                'Not including track 2, set the volume of every track to -6 dB. Solo track 2.',
                [
                    everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4),
                    trackItem('soloTrack', keys, { soloed: true }),
                ],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id, keys.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('applies a leading restriction in a later sentence in "Mute Vocals. Not including track 2, set the volume of every track to -6 dB."', () => {
            const result = compileAndBridge(
                'Mute Vocals. Not including track 2, set the volume of every track to -6 dB.',
                [
                    trackItem('muteTrack', vocals, { muted: true }),
                    everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4),
                ],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 2, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('excludes tracks 2 and 3 in "Set the volume of every track to -6 dB and do not turn track 2 and track 3 down."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not turn track 2 and track 3 down.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, bass.id]);
            expect(result.rejections).toEqual([
                { index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
                { index: 2, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
            ]);
        });

        it('grounds selection in "Mute this track and do not turn track 2 and track 3 down."', () => {
            const result = compileAndBridge(
                'Mute this track and do not turn track 2 and track 3 down.',
                [trackItem('muteTrack', mixVocals, { muted: true })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixVocals.id]);
        });

        it('excludes Vocals and Keys in "Set the volume of every track to -6 dB and do not turn Vocals and Keys down."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not turn Vocals and Keys down.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([drums.id, bass.id]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
                { index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
            ]);
        });

        it('excludes quoted Keys in "Set the volume of every track to -6 dB and do not turn \\"Keys\\" down."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not turn "Keys" down.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('does not exclude quoted Keys for setTrackGain in "Set the volume of every track to -6 dB and do not mute \\"Keys\\"."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not mute "Keys".',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, keys.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([]);
        });

        it('excludes quoted Vocals and Keys in "Set the volume of every track to -6 dB and do not turn \\"Vocals\\" and \\"Keys\\" down."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB and do not turn "Vocals" and "Keys" down.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([drums.id, bass.id]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
                { index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK },
            ]);
        });

        it('scopes written value masking to the writing instruction in "Rename Vocals to Track 2. Mute track 2."', () => {
            const result = compileMix('Rename Vocals to Track 2. Mute track 2.', [
                trackItem('renameTrack', mixVocals, { name: 'Track 2' }),
                trackItem('muteTrack', mixKeys, { muted: true }),
            ]);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'renameTrack', payload: { trackId: mixVocals.id, name: 'Track 2' } },
                { type: 'muteTrack', payload: { trackId: mixKeys.id, muted: true } },
            ]);
        });

        it('excludes track 2 in "Set the volume of every track to -6 dB, leaving track 2 out."', () => {
            const result = compileAndBridge(
                'Set the volume of every track to -6 dB, leaving track 2 out.',
                [everyObjectItem('setTrackGain', { gainDb: -6 }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(payloadTargets(result)).toEqual([vocals.id, drums.id, bass.id]);
            expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
        });

        it('grounds selection in "Mute this track, leaving track 2 out."', () => {
            const result = compileAndBridge(
                'Mute this track, leaving track 2 out.',
                [trackItem('muteTrack', mixVocals, { muted: true })],
                [],
                { ...mixContext, selectedTrackId: mixVocals.id }
            );

            expect(result.rejections).toEqual([]);
            expect(payloadTargets(result)).toEqual([mixVocals.id]);
        });

        it('refuses universal mute when restricted in "Mute all tracks, leaving track 2 out."', () => {
            const result = compileAndBridge(
                'Mute all tracks, leaving track 2 out.',
                [everyObjectItem('muteTrack', { muted: true }, 'track', 4)],
                [],
                unmasteredContext
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'muteTrack', reason: 'Provider mute scope is not explicitly universal' },
                { index: 1, name: 'muteTrack', reason: 'Provider mute scope is not explicitly universal' },
                { index: 2, name: 'muteTrack', reason: 'Provider mute scope is not explicitly universal' },
                { index: 3, name: 'muteTrack', reason: 'Provider mute scope is not explicitly universal' },
            ]);
        });
    });
});

describe('a selection reference stands for no track once the request names one', () => {
    it.each(['set Vocals volume to 75% so it sits better', 'set Vocals volume to 75% to match this track'])(
        'refuses a Keys name selector for "%s" with Keys selected',
        (prompt) => {
            const result = compileAndBridge(prompt, [trackItem('setTrackGain', mixKeys, { gain: 0.75 })], [], {
                ...mixContext,
                selectedTrackId: mixKeys.id,
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
        }
    );

    it('refuses the selected Keys EQ for "it" after the request names Vocals', () => {
        const result = compileAndBridge(
            'turn Vocals down 3 dB and bypass the EQ on it',
            [trackItem('setTrackGain', mixVocals, { deltaDb: -3 }), bypassItem(mixKeysEq, mixKeys.id)],
            [],
            { ...mixContext, selectedTrackId: mixKeys.id }
        );

        expect(payloadTargets(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toContainEqual({
            index: 1,
            name: 'bypassDevice',
            reason: 'Compiled target deviceId is not authorized by the user request',
        });
    });
});

const fragmentDrumBus = createTrack({ id: 'track-fragment-drum-bus', name: 'Drum Bus', kind: 'bus' });
const fragmentFxBus = createTrack({ id: 'track-fragment-fx-bus', name: 'FX Bus', kind: 'bus' });
const fragmentKeys = createTrack({ id: 'track-fragment-keys', name: 'Keys', kind: 'midi' });
const wordStartContext: ProjectContext = {
    ...projectContext,
    tracks: [fragmentDrumBus, fragmentFxBus, fragmentKeys, warmPad, darkPad, master],
};

describe('a name fragment picks its targets only as the start of a word', () => {
    it.each([
        ['turn down the buses by 3 dB', 'bus', [fragmentDrumBus.id, fragmentFxBus.id]],
        ['turn down the keys by 3 dB', 'key', [fragmentKeys.id]],
    ])('grounds "%s"', (prompt, fragment, expected) => {
        const result = compileAndBridge(prompt, [nameFragmentItem(fragment, expected.length)], [], wordStartContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });

    it.each([
        ['turn down the busy part by 3 dB', 'bus', 2],
        ['turn down the keyboard by 3 dB', 'key', 1],
        ['turn down 3 dB and update the mix', 'pad', 2],
        ['turn down the launchpad by 3 dB', 'pad', 2],
        ['turn down the padding by 3 dB', 'pad', 2],
    ])('refuses "%s" for a "%s" fragment', (prompt, fragment, count) => {
        const result = compileAndBridge(prompt, [nameFragmentItem(fragment, count)], [], wordStartContext);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });
});

const writtenVocals = createTrack({ id: 'track-written-vocals', name: 'Vocals' });
const writtenKick = createTrack({ id: 'track-written-kick', name: 'Kick' });
const writtenSnare = createTrack({ id: 'track-written-snare', name: 'Snare' });
const writtenValueContext: ProjectContext = {
    ...projectContext,
    tracks: [writtenVocals, writtenKick, writtenSnare, master],
};

describe('a name written by a call of any action in the batch picks no target', () => {
    it('refuses a gain selector picking a track the request names only inside a new name', () => {
        const result = compileAndBridge(
            'rename Kick to Snare 2 and set Vocals volume to 75%',
            [
                trackItem('renameTrack', writtenKick, { name: 'Snare 2' }),
                trackItem('setTrackGain', writtenSnare, { gain: 0.75 }),
            ],
            [],
            writtenValueContext
        );

        expect(payloadTargets(result)).not.toContain(writtenSnare.id);
        expect(result.rejections).toContainEqual({ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });

    it('grounds a gain selector for a track the request also names plainly', () => {
        const result = compileAndBridge(
            'rename Kick to Snare 2 and set Snare volume to 75%',
            [
                trackItem('renameTrack', writtenKick, { name: 'Snare 2' }),
                trackItem('setTrackGain', writtenSnare, { gain: 0.75 }),
            ],
            [],
            writtenValueContext
        );

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([writtenKick.id, writtenSnare.id]);
    });
});

const formVocals = createTrack({ id: 'track-form-vocals', name: 'Vocals' });
const formDrums = createTrack({ id: 'track-form-drums', name: 'Drums' });
const formKeys = createTrack({ id: 'track-form-keys', name: 'Keys', kind: 'midi' });
const formPads = createTrack({ id: 'track-form-pads', name: 'Pads', kind: 'midi' });
const formHiHat = createTrack({ id: 'track-form-hi-hat', name: 'Hi-Hat' });
const formCafeKeys = createTrack({ id: 'track-form-cafe-keys', name: 'Café Keys', kind: 'midi' });
const formMelodyOne = createTrack({ id: 'track-form-melody-1', name: 'Melody 1', kind: 'midi' });
const formMelodyTwo = createTrack({ id: 'track-form-melody-2', name: 'Melody 2', kind: 'midi' });
const formHarmonyHigh = createTrack({ id: 'track-form-harmony-high', name: 'Harmony High' });
const formHarmonyLow = createTrack({ id: 'track-form-harmony-low', name: 'Harmony Low' });
const nameFormContext: ProjectContext = {
    ...projectContext,
    tracks: [
        formVocals,
        formDrums,
        formKeys,
        formPads,
        formHiHat,
        formCafeKeys,
        formMelodyOne,
        formMelodyTwo,
        formHarmonyHigh,
        formHarmonyLow,
        master,
    ],
};

describe('a name stated in an ordinary form picks its targets', () => {
    it.each([
        ['set the vocal volume to 75%', formVocals],
        ['set the drum volume to 75%', formDrums],
        ['set the key volume to 75%', formKeys],
        ['set the pad volume to 75%', formPads],
        ['set the hi hat volume to 75%', formHiHat],
        ['set cafe keys volume to 75%', formCafeKeys],
    ])('grounds "%s"', (prompt, track) => {
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track, { gain: 0.75 })],
            [],
            nameFormContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track.id]);
    });

    it.each([
        ['set the melodies volume to 75%', 'melody', [formMelodyOne.id, formMelodyTwo.id]],
        ['set the harmonies volume to 75%', 'harmony', [formHarmonyHigh.id, formHarmonyLow.id]],
    ])('grounds "%s" for a "%s" fragment', (prompt, fragment, expected) => {
        const result = compileAndBridge(
            prompt,
            [
                roleItem(
                    'setTrackGain',
                    { gain: 0.75 },
                    { targetArgument: 'trackId', entity: 'track', match: { all: [{ nameIncludes: fragment }] } },
                    expected.length
                ),
            ],
            [],
            nameFormContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });

    it('protects a track a restriction names in an ordinary form', () => {
        const result = compileMix('add an EQ to every audio track but leave the vocal alone', [
            roleItem(
                'addDevice',
                { deviceType: 'builtin-eq' },
                { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                4
            ),
        ]);

        expect(targetsOf(result)).toEqual([mixDrums.id, mixBass.id, mixGuitar.id]);
        expect(result.rejections).toEqual([{ index: 0, name: 'addDevice', reason: UNAUTHORIZED_TRACK }]);
    });
});

describe('"its" refers to the selected track as "it" does', () => {
    it('grounds the selected track a request sets through "its"', () => {
        const result = compileAndBridge(
            'set its volume to 75%',
            [trackItem('setTrackGain', mixVocals, { gain: 0.75 })],
            [],
            {
                ...mixContext,
                selectedTrackId: mixVocals.id,
            }
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id]);
    });

    it('refuses the selected track for "its" once the request names another track', () => {
        const result = compileAndBridge(
            'set Keys volume to 75% so its level sits better',
            [trackItem('setTrackGain', mixVocals, { gain: 0.75 })],
            [],
            { ...mixContext, selectedTrackId: mixVocals.id }
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });
});

function namedTracksContext(names: readonly string[]): {
    context: ProjectContext;
    track: (name: string) => ProjectTrack;
} {
    const tracks = names.map((name) => createTrack({ id: `track-named-${names.indexOf(name)}`, name }));
    return {
        context: { ...projectContext, tracks: [...tracks, master] },
        track: (name) => tracks.find((candidate) => candidate.name === name)!,
    };
}

describe('a stated name picks only the track whose name reads it best', () => {
    it.each([
        ['set Vocal volume to 75%', ['Vocal', 'Vocals'], 'Vocals'],
        ['set Vocals volume to 75%', ['Vocal', 'Vocals'], 'Vocal'],
        ['set Café volume to 75%', ['Café', 'Cafe'], 'Cafe'],
        ['set Cafe volume to 75%', ['Café', 'Cafe'], 'Café'],
        ['set Hi-Hat volume to 75%', ['Hi-Hat', 'Hi Hat'], 'Hi Hat'],
        ['set Hi Hat volume to 75%', ['Hi-Hat', 'Hi Hat'], 'Hi-Hat'],
        ['set Drum Bus volume to 75%', ['Drum', 'Drum Bus'], 'Drum'],
        ['set Bass Drum volume to 75%', ['Bass', 'Bass Drum'], 'Bass'],
        ['set Hi-Hat volume to 75%', ['Hat', 'Hi-Hat'], 'Hat'],
    ])('refuses "%s" for the sibling of %j it does not state, %s', (prompt, names, picked) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track(picked), { gain: 0.75 })],
            [],
            context
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });

    it.each([
        ['set Vocal volume to 75%', ['Vocal', 'Vocals'], 'Vocal'],
        ['set Vocals volume to 75%', ['Vocal', 'Vocals'], 'Vocals'],
        ['set Café volume to 75%', ['Café', 'Cafe'], 'Café'],
        ['set Hi Hat volume to 75%', ['Hi-Hat', 'Hi Hat'], 'Hi Hat'],
        ['set Drum Bus volume to 75%', ['Drum', 'Drum Bus'], 'Drum Bus'],
    ])('grounds "%s" for the track of %j it states, %s', (prompt, names, picked) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track(picked), { gain: 0.75 })],
            [],
            context
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track(picked).id]);
    });

    it.each([
        ['turn down the Drum Bus by 3 dB', ['Drum Bus', 'FX Bus'], 'Bus', 'FX Bus'],
        ['turn down the Drum Bus by 3 dB', ['Drum-Bus', 'FX Bus'], 'Bus', 'FX Bus'],
        ['turn down the Drum Bus by 3 dB', ['Drums', 'Drum Bus'], 'Drum', 'Drums'],
    ])(
        'refuses "%s" among %j for the "%s" fragment it states only inside another name, %s',
        (prompt, names, fragment, sibling) => {
            const { context, track } = namedTracksContext(names);
            const result = compileAndBridge(prompt, [nameFragmentItem(fragment, 2)], [], context);

            expect(targetsOf(result)).toEqual(names.filter((name) => name !== sibling).map((name) => track(name).id));
            expect(result.rejections).toContainEqual({
                index: names.indexOf(sibling),
                name: 'setTrackGain',
                reason: UNAUTHORIZED_TRACK,
            });
        }
    );

    it.each([
        ['turn down the guitars by 3 dB', ['Guitar', 'Guitar 2', "Bob's Guitar"], 'guitar'],
        ['turn down the bass tracks by 3 dB', ['Bass', 'Bass Drum', 'Sub Bass'], 'bass'],
        ['turn down the synths by 3 dB', ['Synth', 'Synth 2'], 'synth'],
        ['turn down the vocals by 3 dB', ['Vocals', 'Vocal Lead'], 'vocal'],
        ['turn down all vocal tracks by 3 dB', ['Vocals', 'Vocal Lead'], 'vocal'],
    ])('grounds "%s" among %j for the "%s" fragment a whole name reads no further than', (prompt, names, fragment) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(prompt, [nameFragmentItem(fragment, names.length)], [], context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(names.map((name) => track(name).id));
    });
});

describe('a name fragment stated only inside a restriction picks no target', () => {
    it('refuses a "bass" fragment the request states only in what it leaves alone', () => {
        const { context } = namedTracksContext(['Drums', 'Bass DI']);
        const result = compileAndBridge(
            'turn down the drums by 3 dB but leave Bass Verse alone',
            [nameFragmentItem('bass', 1)],
            [],
            context
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });
});

describe('a name stated with its punctuation folded picks its track as the shared resolver reads it', () => {
    it.each([
        ['set Kick In volume to 75%', 'Kick (In)'],
        ['set Synth 1 volume to 75%', 'Synth #1'],
        ['set Keys volume to 75%', '🎹 Keys'],
        ['set Guitar L R volume to 75%', 'Guitar L/R'],
        ["set Jose's Guitar volume to 75%", 'Jose’s Guitar'],
        ['set Jose’s Guitar volume to 75%', "Jose's Guitar"],
    ])('grounds "%s" for %s', (prompt, name) => {
        const { context, track } = namedTracksContext([name, 'Snare']);
        const result = compileAndBridge(prompt, [trackItem('setTrackGain', track(name), { gain: 0.75 })], [], context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track(name).id]);
    });
});

describe('list punctuation between two names never states the name joining them', () => {
    const listed = namedTracksContext(['Bass', 'Drums', 'Bass Drums']);
    const turnDownTrack = (name: string) => trackItem('setTrackGain', listed.track(name), { deltaDb: -3 });
    it.each([
        'Turn down Bass & Drums by 3 dB',
        'Turn down Bass + Drums by 3 dB',
        'Turn down Bass / Drums by 3 dB',
        'Turn down Bass; Drums by 3 dB',
        'Turn down Bass. Drums stay as they are.',
        'Turn down these tracks by 3 dB:\n- Bass\n- Drums',
    ])('refuses a Bass Drums pick for %j', (prompt) => {
        const result = compileAndBridge(prompt, [turnDownTrack('Bass Drums')], [], listed.context);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });

    // "Turn down Bass; Drums by 3 dB" is left out: its first clause states no figure, so the value
    // check refuses the Bass call whatever the target reading.
    it.each([
        'Turn down Bass & Drums by 3 dB',
        'Turn down Bass + Drums by 3 dB',
        'Turn down Bass / Drums by 3 dB',
        'Turn down these tracks by 3 dB:\n- Bass\n- Drums',
        'Turn down Bass and Drums by 3 dB',
    ])('grounds the Bass and Drums picks for %j', (prompt) => {
        const result = compileAndBridge(prompt, [turnDownTrack('Bass'), turnDownTrack('Drums')], [], listed.context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([listed.track('Bass').id, listed.track('Drums').id]);
    });

    it('grounds a Bass Drums pick the request types', () => {
        const result = compileAndBridge(
            'Turn down Bass Drums by 3 dB',
            [turnDownTrack('Bass Drums')],
            [],
            listed.context
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([listed.track('Bass Drums').id]);
    });
});

describe("a name's words join across space and dashes, and across other punctuation only where the name has it or no other name follows", () => {
    const listed = namedTracksContext(['Bass', 'Drums', 'Bass Drums']);
    it.each([
        'set "Bass" "Drums" volume to 50%',
        'set Bass | Drums volume to 50%',
        'set Bass • Drums volume to 50%',
        'set Bass (Drums) volume to 50%',
        'set Bass: Drums volume to 50%',
        'set Bass * Drums volume to 50%',
        'set Bass + Drums volume to 50%',
    ])('refuses a Bass Drums pick for %j', (prompt) => {
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', listed.track('Bass Drums'), { gain: 0.5 })],
            [],
            listed.context
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });

    // A dash joins a name's words as a space does, spaced or not, so "Bass - Drums" states Bass Drums.
    it.each(['set Bass - Drums volume to 50%', 'set Bass-Drums volume to 50%', 'set Bass — Drums volume to 50%'])(
        'grounds a Bass Drums pick for %j',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [trackItem('setTrackGain', listed.track('Bass Drums'), { gain: 0.5 })],
                [],
                listed.context
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result)).toEqual([listed.track('Bass Drums').id]);
        }
    );

    it.each([
        ['set hi hat volume to 50%', 'Hi-Hat'],
        ['set hi_hat volume to 50%', 'Hi-Hat'],
        ['set Hi-Hat volume to 50%', 'Hi-Hat'],
        ['set Hi–Hat volume to 50%', 'Hi-Hat'],
        ['set Kick In volume to 50%', 'Kick (In)'],
        ['set Lead/Guitar volume to 50%', 'Lead/Guitar'],
        ['set Bass - Drums volume to 50%', 'Bass-Drums'],
        ['set Lead-Vox volume to 50%', 'Lead Vox'],
        ['set Lead–Vox volume to 50%', 'Lead Vox'],
        ['set Lead—Vox volume to 50%', 'Lead Vox'],
        ['set Hi-Hat volume to 50%', 'Hi Hat'],
        ['set drum-bus volume to 50%', 'Drum Bus'],
        ['set Guitar-2 volume to 50%', 'Guitar 2'],
        ['set 808-Kick volume to 50%', '808 Kick'],
        ['set kick-in volume to 50%', 'Kick (In)'],
        ['set Vox-Dbl volume to 50%', 'Vox.Dbl'],
        ['set Guitar L-R volume to 50%', 'Guitar L/R'],
        ['set Sax-Alto volume to 50%', 'Sax: Alto'],
        ['set Bass-Upright volume to 50%', 'Bass, Upright'],
        ['set R&B-Keys volume to 50%', 'R&B Keys'],
        ["set Rock-'n'-Roll volume to 50%", "Rock 'n' Roll"],
        ['set Bob`s Bass volume to 50%', "Bob's Bass"],
        ['set Bob′s Bass volume to 50%', "Bob's Bass"],
        ["set Bob's Bass volume to 50%", 'Bob`s Bass'],
    ])('grounds "%s" for %s', (prompt, name) => {
        const { context, track } = namedTracksContext([name, 'Snare']);
        const result = compileAndBridge(prompt, [trackItem('setTrackGain', track(name), { gain: 0.5 })], [], context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track(name).id]);
    });

    // Punctuation the name lacks joins its words when what follows names no other track by itself.
    it.each([
        ['set mid-side volume to 50%', ['Mid/Side', 'Mid', 'Side'], 'Mid/Side'],
        ['set Hi/Hat volume to 50%', ['Hi Hat', 'Snare'], 'Hi Hat'],
        ['set hi-hat volume to 50%', ['Hi Hat', 'Snare'], 'Hi Hat'],
        ['set kick-in volume to 50%', ['Kick (In)', 'Kick', 'Kick Out'], 'Kick (In)'],
        ['set kick (out) volume to 50%', ['Kick (In)', 'Kick', 'Kick Out'], 'Kick Out'],
        ['set drums/bus volume to 50%', ['Drums', 'Drums Bus'], 'Drums Bus'],
        ['set drums-bus volume to 50%', ['Drums', 'Drums Bus'], 'Drums Bus'],
        ['set kick-2 volume to 50%', ['Kick', 'Kick 2'], 'Kick 2'],
        ['set vocals–lead volume to 50%', ['Vocals Lead', 'Vocals'], 'Vocals Lead'],
    ])('grounds "%s" among %j for %s', (prompt, names, picked) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(prompt, [trackItem('setTrackGain', track(picked), { gain: 0.5 })], [], context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track(picked).id]);
    });

    it.each([
        ['set drums/bus volume to 50%', ['Drums', 'Drums Bus'], 'Drums'],
        ['set kick (out) volume to 50%', ['Kick (In)', 'Kick', 'Kick Out'], 'Kick'],
        ['set kick-2 volume to 50%', ['Kick', 'Kick 2'], 'Kick'],
    ])('refuses "%s" among %j for the shorter %s it reads past', (prompt, names, picked) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(prompt, [trackItem('setTrackGain', track(picked), { gain: 0.5 })], [], context);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });
});

describe('a device name fragment picks only on the track the request names as owner', () => {
    const ownedVocals = createTrack({
        id: 'track-owned-vocals',
        name: 'Vocals',
        devices: [{ id: 'device-owned-vocals-eq', type: 'builtin-eq', name: 'EQ', bypassed: false }],
    });
    const ownedKeys = createTrack({
        id: 'track-owned-keys',
        name: 'Keys',
        kind: 'midi',
        devices: [{ id: 'device-owned-keys-eq', type: 'builtin-eq', name: 'EQ', bypassed: false }],
    });
    const ownedContext: ProjectContext = { ...projectContext, tracks: [ownedVocals, ownedKeys, master] };
    const [vocalsOwnedEq, keysOwnedEq] = [ownedVocals.devices[0]!, ownedKeys.devices[0]!];
    const bypassEqs: CompiledItem = roleItem(
        'bypassDevice',
        { bypassed: true },
        { targetArgument: 'deviceId', entity: 'device', match: { all: [{ nameIncludes: 'EQ' }] } },
        2
    );

    it.each([
        ['bypass the EQ on Vocals', vocalsOwnedEq.id, 1],
        ['bypass the EQ on Keys', keysOwnedEq.id, 0],
    ])('grounds only the EQ "%s" names the owner of', (prompt, keptId, refusedIndex) => {
        const result = compileAndBridge(prompt, [bypassEqs], [], ownedContext);

        expect(targetsOf(result, 'deviceId')).toEqual([keptId]);
        expect(result.rejections).toEqual([
            {
                index: refusedIndex,
                name: 'bypassDevice',
                reason: 'Compiled target deviceId is not authorized by the user request',
            },
        ]);
    });

    it.each([
        ['bypass the Vocals EQ', null],
        ['bypass Vocals EQ', null],
        ['bypass the EQ of Vocals', null],
        ['bypass the EQ for Vocals', null],
        ["bypass Vocals' EQ", null],
        ['bypass the EQ (Vocals)', null],
        ['mute Vocals and bypass its EQ', ownedVocals.id],
        ['bypass the EQ on that track', ownedVocals.id],
        ['bypass the EQ on this track', ownedVocals.id],
    ])('grounds only the Vocals EQ for "%s" with %s selected', (prompt, selectedTrackId) => {
        const result = compileAndBridge(prompt, [bypassEqs], [], { ...ownedContext, selectedTrackId });

        expect(targetsOf(result, 'deviceId')).toEqual([vocalsOwnedEq.id]);
        expect(result.rejections).toContainEqual({
            index: 1,
            name: 'bypassDevice',
            reason: 'Compiled target deviceId is not authorized by the user request',
        });
    });

    it.each(['Mute Keys. Bypass the EQ.', 'Mute track 2. Bypass the EQ.', 'Mute Keys and bypass the EQ.'])(
        'refuses every EQ when only another instruction of "%s" names a track',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [trackItem('muteTrack', ownedKeys, { muted: true }), bypassEqs],
                [],
                ownedContext
            );

            expect(payloadTargets(result)).toEqual([ownedKeys.id]);
            expect(result.rejections).toEqual(
                [1, 2].map((index) => ({
                    index,
                    name: 'bypassDevice',
                    reason: 'Compiled target deviceId is not authorized by the user request',
                }))
            );
        }
    );

    it.each(['bypass the EQs on Vocals and Keys', 'bypass the Vocals and Keys EQs', 'bypass every EQ'])(
        'grounds both EQs for "%s"',
        (prompt) => {
            const result = compileAndBridge(prompt, [bypassEqs], [], ownedContext);

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([vocalsOwnedEq.id, keysOwnedEq.id]);
        }
    );
});

describe('a clip name fragment picks only on the track the request names as owner', () => {
    const verseClip = (id: string, type: 'audio' | 'midi') => ({
        id,
        name: 'Verse',
        type,
        startBeat: 0,
        endBeat: 8,
        noteCount: type === 'midi' ? 4 : 0,
    });
    const clipVocals: ProjectTrack = {
        ...createTrack({ id: 'track-clip-vocals', name: 'Vocals' }),
        clipCount: 1,
        clips: [verseClip('clip-vocals-verse', 'audio')],
    };
    const clipKeys: ProjectTrack = {
        ...createTrack({ id: 'track-clip-keys', name: 'Keys', kind: 'midi' }),
        clipCount: 1,
        clips: [verseClip('clip-keys-verse', 'midi')],
    };
    const clipContext: ProjectContext = { ...projectContext, tracks: [clipVocals, clipKeys, master] };
    const muteVerseClips: CompiledItem = roleItem(
        'muteClip',
        { muted: true },
        { targetArgument: 'clipId', entity: 'clip', match: { all: [{ nameIncludes: 'Verse' }] } },
        2
    );

    it('grounds only the Verse clip on the track "mute the Verse clip on Vocals" names', () => {
        const result = compileAndBridge('mute the Verse clip on Vocals', [muteVerseClips], [], clipContext);

        expect(targetsOf(result, 'clipId')).toEqual(['clip-vocals-verse']);
        expect(result.rejections).toEqual([
            { index: 1, name: 'muteClip', reason: 'Compiled target clipId is not authorized by the user request' },
        ]);
    });

    it.each(['mute the Vocals Verse clip', "mute Vocals' Verse clip"])(
        'grounds only the Verse clip on the track "%s" names',
        (prompt) => {
            const result = compileAndBridge(prompt, [muteVerseClips], [], clipContext);

            expect(targetsOf(result, 'clipId')).toEqual(['clip-vocals-verse']);
            expect(result.rejections).toContainEqual({
                index: 1,
                name: 'muteClip',
                reason: 'Compiled target clipId is not authorized by the user request',
            });
        }
    );

    it('grounds both Verse clips for "mute the Verse clips on Vocals and Keys"', () => {
        const result = compileAndBridge('mute the Verse clips on Vocals and Keys', [muteVerseClips], [], clipContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'clipId')).toEqual(['clip-vocals-verse', 'clip-keys-verse']);
    });
});

describe('an automation lane name fragment picks only on the track the request names as owner', () => {
    const volumeLane = (id: string, trackId: string): NonNullable<ProjectContext['automationLanes']>[number] => ({
        id,
        trackId,
        parameterId: 'volume',
        name: 'Volume',
        enabled: true,
        minValue: 0,
        maxValue: 1,
        points: [
            { beat: 0, value: 0.2, curve: 'linear' },
            { beat: 8, value: 0.8, curve: 'linear' },
        ],
    });
    const laneContext: ProjectContext = {
        ...projectContext,
        tracks: [vocals, keys, master],
        automationLanes: [volumeLane('lane-vocals-volume', vocals.id), volumeLane('lane-keys-volume', keys.id)],
    };
    const invertVolumeLanes: CompiledItem = roleItem(
        'invertAutomation',
        {},
        { targetArgument: 'laneId', entity: 'automation-lane', match: { all: [{ nameIncludes: 'Volume' }] } },
        2
    );

    it('grounds only the Volume lane on the track "invert automation of the Volume lane on Vocals" names', () => {
        const result = compileAndBridge(
            'invert automation of the Volume lane on Vocals',
            [invertVolumeLanes],
            [],
            laneContext
        );

        expect(targetsOf(result, 'laneId')).toEqual(['lane-vocals-volume']);
        expect(result.rejections).toEqual([
            {
                index: 1,
                name: 'invertAutomation',
                reason: 'Compiled target laneId is not authorized by the user request',
            },
        ]);
    });

    it('grounds both Volume lanes for "invert automation of the Volume lanes on Vocals and Keys"', () => {
        const result = compileAndBridge(
            'invert automation of the Volume lanes on Vocals and Keys',
            [invertVolumeLanes],
            [],
            laneContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'laneId')).toEqual(['lane-vocals-volume', 'lane-keys-volume']);
    });
});

describe('a selection reference listed beside a named track states the selected track', () => {
    const kickIn = createTrack({ id: 'track-listed-kick-in', name: 'Kick (In)' });
    const kickOut = createTrack({ id: 'track-listed-kick-out', name: 'Kick (Out)' });
    const kickContext: ProjectContext = {
        ...mixContext,
        tracks: [kickIn, kickOut, master],
        selectedTrackId: kickOut.id,
    };
    const keysSelected: ProjectContext = { ...mixContext, selectedTrackId: mixKeys.id };

    it.each(['add an EQ to Kick (In) and this track', 'add an EQ to this track and Kick (In)'])(
        'grounds both kicks for "%s" with Kick (Out) selected',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [addDeviceItem(kickIn, 'builtin-eq'), addDeviceItem(kickOut, 'builtin-eq')],
                [],
                kickContext
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result)).toEqual([kickIn.id, kickOut.id]);
        }
    );

    it.each(['add an EQ to Vocals and the selected track', 'add an EQ to Vocals, and also to it'])(
        'grounds Vocals and the selected Keys for "%s"',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [addDeviceItem(mixVocals, 'builtin-eq'), addDeviceItem(mixKeys, 'builtin-eq')],
                [],
                keysSelected
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result)).toEqual([mixVocals.id, mixKeys.id]);
        }
    );

    it.each(['bypass the EQ on this track and on Vocals', 'bypass the EQ on Vocals and on this track'])(
        'grounds the Vocals EQ and the selected Keys EQ for "%s"',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [bypassItem(mixVocalsEq, mixVocals.id), bypassItem(mixKeysEq, mixKeys.id)],
                [],
                keysSelected
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual([mixVocalsEq.id, mixKeysEq.id]);
        }
    );
});

function namedEq(id: string): ProjectTrack['devices'][number] {
    return { id, type: 'builtin-eq', name: 'EQ', bypassed: false };
}

function bypassEqsItem(predicates: Record<string, string>[], count: number): CompiledItem {
    return roleItem(
        'bypassDevice',
        { bypassed: true },
        { targetArgument: 'deviceId', entity: 'device', match: { all: predicates } },
        count
    );
}

const UNAUTHORIZED_DEVICE = 'Compiled target deviceId is not authorized by the user request';

describe('a selector picking by kind beside a name fragment keeps the owners it selects', () => {
    const groupVocals = createTrack({
        id: 'track-group-vocals',
        name: 'Vocals',
        devices: [namedEq('eq-group-vocals')],
    });
    const groupKeys = createTrack({
        id: 'track-group-keys',
        name: 'Keys',
        kind: 'midi',
        devices: [namedEq('eq-group-keys')],
    });
    const groupRnbKeys = createTrack({
        id: 'track-group-rnb-keys',
        name: 'R&B Keys',
        kind: 'midi',
        devices: [namedEq('eq-group-rnb-keys')],
    });
    const groupContext: ProjectContext = { ...projectContext, tracks: [groupVocals, groupKeys, groupRnbKeys, master] };

    it.each(['bypass the EQ on Vocals and all MIDI tracks', 'bypass every EQ on Vocals and the MIDI tracks'])(
        'grounds the Vocals EQ and both MIDI EQs for "%s"',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [
                    bypassItem(groupVocals.devices[0]!, groupVocals.id),
                    bypassEqsItem([{ nameIncludes: 'EQ' }, { kind: 'midi' }], 2),
                ],
                [],
                groupContext
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result, 'deviceId')).toEqual(['eq-group-vocals', 'eq-group-keys', 'eq-group-rnb-keys']);
        }
    );

    it('narrows a selector picking by the name fragment alone to the named Vocals', () => {
        const result = compileAndBridge(
            'bypass the EQ on Vocals and all MIDI tracks',
            [bypassEqsItem([{ nameIncludes: 'EQ' }], 3)],
            [],
            groupContext
        );

        expect(targetsOf(result, 'deviceId')).toEqual(['eq-group-vocals']);
        expect(result.rejections).toEqual([
            { index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE },
            { index: 2, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE },
        ]);
    });
});

describe('"it" and "its" stand for the selected track only outside object names and beside no named track', () => {
    const pronounVocals = createTrack({
        id: 'track-pronoun-vocals',
        name: 'Vocals',
        devices: [namedEq('eq-pronoun-vocals')],
    });
    const pronounKeys = createTrack({
        id: 'track-pronoun-keys',
        name: 'Keys',
        kind: 'midi',
        devices: [namedEq('eq-pronoun-keys')],
    });
    const playIt = createTrack({
        id: 'track-pronoun-play-it',
        name: 'Play It',
        devices: [namedEq('eq-pronoun-play-it')],
    });
    const keysSelected = (tracks: ProjectTrack[]): ProjectContext => ({
        ...projectContext,
        tracks: [...tracks, master],
        selectedTrackId: pronounKeys.id,
    });

    it('grounds only the Play It EQ for "bypass the EQ on Play It" with Keys selected', () => {
        const result = compileAndBridge(
            'bypass the EQ on Play It',
            [bypassEqsItem([{ nameIncludes: 'EQ' }], 2)],
            [],
            keysSelected([playIt, pronounKeys])
        );

        expect(targetsOf(result, 'deviceId')).toEqual(['eq-pronoun-play-it']);
        expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    // "It" here sits inside a clip's name and the request names no track, so only reading the pronoun
    // outside object names keeps the selected Keys from narrowing the owner to itself.
    it('grounds the Hit It Verse clip on Vocals for "mute the Hit It Verse clip" with Keys selected', () => {
        const clip = (id: string, name: string, type: 'audio' | 'midi') => ({
            id,
            name,
            type,
            startBeat: 0,
            endBeat: 8,
            noteCount: type === 'midi' ? 4 : 0,
        });
        const hitItVocals: ProjectTrack = {
            ...createTrack({ id: 'track-pronoun-hit-it-vocals', name: 'Vocals' }),
            clipCount: 1,
            clips: [clip('clip-pronoun-hit-it-verse', 'Hit It Verse', 'audio')],
        };
        const verseKeys: ProjectTrack = {
            ...createTrack({ id: 'track-pronoun-verse-keys', name: 'Keys', kind: 'midi' }),
            clipCount: 1,
            clips: [clip('clip-pronoun-keys-verse', 'Verse', 'midi')],
        };
        const muteVerseClips = roleItem(
            'muteClip',
            { muted: true },
            { targetArgument: 'clipId', entity: 'clip', match: { all: [{ nameIncludes: 'Verse' }] } },
            2
        );

        const result = compileAndBridge('mute the Hit It Verse clip', [muteVerseClips], [], {
            ...projectContext,
            tracks: [hitItVocals, verseKeys, master],
            selectedTrackId: verseKeys.id,
        });

        expect(targetsOf(result, 'clipId')).toEqual(['clip-pronoun-hit-it-verse']);
        expect(result.rejections).toEqual([
            { index: 1, name: 'muteClip', reason: 'Compiled target clipId is not authorized by the user request' },
        ]);
    });

    // "bypass the EQ on Vocals if it clips" is left out: grounding refuses a bypass under an "if"
    // clause whatever the target reading, so the row would observe nothing of this one.
    it.each(['bypass the EQ on Vocals so it sounds clearer', 'bypass the EQ on Vocals, then pan it left'])(
        'grounds only the Vocals EQ for "%s" with Keys selected',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [bypassEqsItem([{ nameIncludes: 'EQ' }], 2)],
                [],
                keysSelected([pronounVocals, pronounKeys])
            );

            expect(targetsOf(result, 'deviceId')).toEqual(['eq-pronoun-vocals']);
            expect(result.rejections).toContainEqual({ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE });
        }
    );

    it('grounds only the selected Keys EQ for "bypass its EQ"', () => {
        const result = compileAndBridge(
            'bypass its EQ',
            [bypassEqsItem([{ nameIncludes: 'EQ' }], 2)],
            [],
            keysSelected([pronounVocals, pronounKeys])
        );

        expect(targetsOf(result, 'deviceId')).toEqual(['eq-pronoun-keys']);
        expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it('grounds both EQs for "bypass the EQ on Vocals and on it", which lists "it" beside Vocals', () => {
        const result = compileAndBridge(
            'bypass the EQ on Vocals and on it',
            [bypassEqsItem([{ nameIncludes: 'EQ' }], 2)],
            [],
            keysSelected([pronounVocals, pronounKeys])
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual(['eq-pronoun-vocals', 'eq-pronoun-keys']);
    });
});

describe('a name never joins words across punctuation where another name starts past it', () => {
    const listed = namedTracksContext(['Bass', 'Bass Drum', 'Drum Bus']);
    const setTrack = (name: string) => trackItem('setTrackGain', listed.track(name), { gain: 0.5 });

    it('refuses a Bass Drum pick for "set Bass & Drum Bus volume to 50%"', () => {
        const result = compileAndBridge(
            'set Bass & Drum Bus volume to 50%',
            [setTrack('Bass Drum')],
            [],
            listed.context
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });

    it('grounds the Bass and Drum Bus picks for "set Bass & Drum Bus volume to 50%"', () => {
        const result = compileAndBridge(
            'set Bass & Drum Bus volume to 50%',
            [setTrack('Bass'), setTrack('Drum Bus')],
            [],
            listed.context
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([listed.track('Bass').id, listed.track('Drum Bus').id]);
    });
});

describe('a typed name reads every dash as the hyphen and its letters composed', () => {
    it.each([
        ['set Hi–Hat volume to 50%', 'Hi-Hat', 'Hi Hat'],
        ['set Lead–Vox volume to 50%', 'Lead-Vox', 'Lead Vox'],
        // The prompt types Café decomposed (NFD), the track name composed (NFC).
        ['set Café volume to 50%', 'Café', 'Cafe'],
    ])('grounds "%s" for %s and refuses its sibling %s', (prompt, typed, sibling) => {
        const { context, track } = namedTracksContext([typed, sibling]);

        const typedResult = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track(typed), { gain: 0.5 })],
            [],
            context
        );
        expect(typedResult.rejections).toEqual([]);
        expect(targetsOf(typedResult)).toEqual([track(typed).id]);

        const siblingResult = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track(sibling), { gain: 0.5 })],
            [],
            context
        );
        expect(siblingResult.actions).toEqual([]);
        expect(siblingResult.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });
});

const ROLE_AUDIO_TRACK_IDS = roleContext.tracks.filter((track) => track.kind === 'audio').map((track) => track.id);

describe('a role, family or kind selection never widens past the role its clause states', () => {
    it('refuses the backing vocals a vocal-family selection reaches for "turn down the lead vocal by 3 dB"', () => {
        const result = compileAndBridge(
            'turn down the lead vocal by 3 dB',
            [turnDown({ roleFamily: 'vocal' }, 3)],
            [],
            roleContext
        );

        expect(targetsOf(result)).not.toContain(backingVoxOne.id);
        expect(targetsOf(result)).not.toContain(backingVoxTwo.id);
        expect(result.rejections).not.toEqual([]);
    });

    it('refuses the backing vocals a role protection names for "... but not the backing vocals"', () => {
        const result = compileAndBridge(
            'turn down the vocals by 3 dB but not the backing vocals',
            [turnDown({ roleFamily: 'vocal' }, 3)],
            [],
            roleContext
        );

        expect(targetsOf(result)).not.toContain(backingVoxOne.id);
        expect(targetsOf(result)).not.toContain(backingVoxTwo.id);
        expect(result.rejections).not.toEqual([]);
    });

    it('refuses the vocals a kind selection reaches for "turn down every audio track by 3 dB, not the vocals"', () => {
        const result = compileAndBridge(
            'turn down every audio track by 3 dB, not the vocals',
            [
                roleItem(
                    'setTrackGain',
                    { deltaDb: -3 },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                    ROLE_AUDIO_TRACK_IDS.length
                ),
            ],
            [],
            roleContext
        );

        expect(targetsOf(result)).not.toContain(leadVox.id);
        expect(targetsOf(result)).not.toContain(backingVoxOne.id);
        expect(result.rejections).not.toEqual([]);
    });

    it('refuses the drums a prohibition continues to past a coordinated not', () => {
        const result = compileAndBridge(
            'Do not change Rhodes, not Bass DI and the drums. Turn down every audio track by 3 dB.',
            [
                roleItem(
                    'setTrackGain',
                    { deltaDb: -3 },
                    { targetArgument: 'trackId', entity: 'track', where: { kind: 'audio' } },
                    ROLE_AUDIO_TRACK_IDS.length
                ),
            ],
            [],
            roleContext
        );

        expect(targetsOf(result)).toContain(bassDi.id);
        expect(targetsOf(result)).not.toContain(rhodes.id);
        expect(targetsOf(result)).not.toContain(kickIn.id);
        expect(targetsOf(result)).not.toContain(snareTop.id);
        expect(result.rejections).not.toEqual([]);
    });
});

describe('a compiled value pairs with the track its clause states it for', () => {
    it('refuses Drums at the value "set Vocals volume to 75%, Drums to 60%" gives Vocals', () => {
        const result = compileMix('set Vocals volume to 75%, Drums to 60%', [
            trackItem('setTrackGain', mixDrums, { gain: 0.75 }),
            trackItem('setTrackGain', mixVocals, { gain: 0.6 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(2);
    });

    it('grounds the correctly paired "set Vocals volume to 75%, Drums to 60%"', () => {
        const result = compileMix('set Vocals volume to 75%, Drums to 60%', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.6 }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixDrums.id]);
    });
});

describe('a call reads the figures of the other tracks in its scope only where they may be its own', () => {
    it.each([
        // Vocals binds no figure of its own, so the 60% Drums states is read for it too.
        ['set Drums volume to 60% and Vocals too', [mixDrums, mixVocals], 0.6],
    ])('grounds "%s" for every track', (prompt, tracks, gain) => {
        const result = compileMix(
            prompt,
            tracks.map((track) => trackItem('setTrackGain', track, { gain }))
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(tracks.map((track) => track.id));
    });

    it.each([
        ['set the volume to 75% on Vocals from bar 5 and Drums from bar 9', '"from bar 5"'],
        ['set the volume to 75% on Vocals and Drums from bar 9', '"Drums from bar 9"'],
    ])('refuses %j: a bar range limits a whole-song level', (prompt, quotedRange) => {
        const result = compileMix(prompt, [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.75 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(2);
        for (const rejection of result.rejections) {
            expect(rejection.reason).toContain('limits it to part of the song');
        }
        expect(result.rejections.some((rejection) => rejection.reason.includes(quotedRange))).toBe(true);
    });

    it.each([
        ['set the volume to 75% on Vocals and Drums'],
        ['set the volume to 75% on Vocals from bar 5 and Drums from bar 9'],
        ['set the volume to 75% on Vocals, Drums to 60%'],
    ])('refuses Vocals at 90 percent for "%s", which states 75 percent before every track it names', (prompt) => {
        const result = compileMix(prompt, [trackItem('setTrackGain', mixVocals, { gain: 0.9 })]);

        expect(result.rejections).not.toEqual([]);
    });

    // Each clause states its own track's level, though Vocals' stands before its name.
    it('grounds both tracks for "set the volume to 75% on Vocals, Drums to 60%"', () => {
        const result = compileMix('set the volume to 75% on Vocals, Drums to 60%', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.6 }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixDrums.id]);
    });

    it.each([
        ['set the volume to 75% on Vocals, Drums to 60%'],
        ['set the volume to 75% on Vocals, Drums to 60%, Keys to 50%'],
    ])('refuses Drums at the level "%s" gives Vocals', (prompt) => {
        const result = compileMix(prompt, [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.75 }),
        ]);

        expect(targetsOf(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toHaveLength(1);
    });

    it('refuses Keys at the 60% "set the volume to 75% on Vocals, Drums to 60%, Keys to 50%" gives Drums', () => {
        const result = compileMix('set the volume to 75% on Vocals, Drums to 60%, Keys to 50%', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.6 }),
            trackItem('setTrackGain', mixKeys, { gain: 0.6 }),
        ]);

        expect(targetsOf(result)).toEqual([mixVocals.id, mixDrums.id]);
        expect(result.rejections).toHaveLength(1);
    });

    it('refuses Drums at the 75% Vocals takes in a continued scope that opens after another instruction', () => {
        const result = compileMix('Mute Bass, then set the volume to 75% on Vocals, Drums to 60%', [
            trackItem('muteTrack', mixBass, { muted: true }),
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.75 }),
        ]);

        expect(targetsOf(result)).toEqual([mixBass.id, mixVocals.id]);
        expect(result.rejections).toHaveLength(1);
    });

    it.each([
        ['set Vocals volume to 75%, the Drums to 60%', 0.6],
        ['set Vocals volume to 75%, Drums at 60%', 0.6],
        ['set Vocals volume to 75%, Drums to .5%', 0.005],
    ])('grounds the Drums continuation of "%s"', (prompt, drumsGain) => {
        const result = compileMix(prompt, [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: drumsGain }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixDrums.id]);
    });

    it('grounds Vocals for "set Vocals volume to 75%, Reverb to 30%", whose Reverb is a device parameter, never a track', () => {
        const vocalsWithReverb = createTrack({
            id: mixVocals.id,
            name: mixVocals.name,
            devices: [
                ...mixVocals.devices,
                {
                    id: 'device-mix-vocals-reverb',
                    type: 'builtin-reverb',
                    bypassed: false,
                    parameters: [
                        { id: 'mix', name: 'Reverb', type: 'float', value: 0.2, minValue: 0, maxValue: 1, unit: '%' },
                    ],
                },
            ],
        });
        const reverbContext: ProjectContext = {
            ...mixContext,
            tracks: mixContext.tracks.map((track) => (track.id === mixVocals.id ? vocalsWithReverb : track)),
        };

        const result = compileAndBridge(
            'set Vocals volume to 75%, Reverb to 30%',
            [trackItem('setTrackGain', vocalsWithReverb, { gain: 0.75 })],
            [],
            reverbContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id]);
    });

    // A continuation is the track and its figure alone, as a decibel continuation is; a lead word asks.
    it.each([['set Vocals volume to 75%, plus Drums to 60%'], ['set Vocals volume to 75%, also Drums to 60%']])(
        'refuses Drums for "%s", whose clause opens on a word no continuation takes',
        (prompt) => {
            const result = compileMix(prompt, [
                trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
                trackItem('setTrackGain', mixDrums, { gain: 0.6 }),
            ]);

            expect(targetsOf(result)).toEqual([mixVocals.id]);
            expect(result.rejections.map((rejection) => rejection.index)).toEqual([1]);
        }
    );

    it('refuses Vocals at 75% for "set Vocals volume to 75%, Drums to 60%, Vocals to 50%", which states Vocals twice', () => {
        const result = compileMix('set Vocals volume to 75%, Drums to 60%, Vocals to 50%', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
        ]);

        expect(result.rejections).not.toEqual([]);
    });

    it('refuses Drums for "set Vocals volume to 75%, Drums to 60% of Bass", which says more than a level', () => {
        const result = compileMix('set Vocals volume to 75%, Drums to 60% of Bass', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.6 }),
        ]);

        expect(targetsOf(result)).not.toContain(mixDrums.id);
    });

    it('refuses Drums at 60% for "set Vocals volume to -6 dB, Drums to 60%", which continues no percent level', () => {
        const result = compileMix('set Vocals volume to -6 dB, Drums to 60%', [
            trackItem('setTrackGain', mixVocals, { gainDb: -6 }),
            trackItem('setTrackGain', mixDrums, { gain: 0.6 }),
        ]);

        expect(targetsOf(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([
            {
                index: 1,
                name: 'setTrackGain',
                reason: 'Provider value gain must use the decibel form the request states',
            },
        ]);
    });
});

describe('a word of a track name that is a stop word of the request states no track', () => {
    it('grounds "Mute Vocals. Add a compressor to it." beside a track named Synth A', () => {
        const synthA = createTrack({ id: 'track-mix-synth-a', name: 'Synth A' });
        const result = compileAndBridge(
            'Mute Vocals. Add a compressor to it.',
            [trackItem('muteTrack', mixVocals, { muted: true }), addDeviceItem(mixVocals, 'builtin-compressor')],
            [],
            { ...mixContext, tracks: [...mixContext.tracks, synthA] }
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixVocals.id]);
    });

    it('grounds "Mute Vocals. Add 1 compressor to it." beside a track named Synth 1', () => {
        const synth1 = createTrack({ id: 'track-mix-synth-1', name: 'Synth 1' });
        const result = compileAndBridge(
            'Mute Vocals. Add 1 compressor to it.',
            [trackItem('muteTrack', mixVocals, { muted: true }), addDeviceItem(mixVocals, 'builtin-compressor')],
            [],
            { ...mixContext, tracks: [...mixContext.tracks, synth1] }
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixVocals.id]);
    });
});

describe('an ordinary word that only starts a track name states no track', () => {
    it('grounds "Mute Vocals. Add a compressor to it." beside a track named Toms', () => {
        const toms = createTrack({ id: 'track-mix-toms', name: 'Toms' });
        const result = compileAndBridge(
            'Mute Vocals. Add a compressor to it.',
            [trackItem('muteTrack', mixVocals, { muted: true }), addDeviceItem(mixVocals, 'builtin-compressor')],
            [],
            { ...mixContext, tracks: [...mixContext.tracks, toms] }
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixVocals.id]);
    });

    it('grounds "Mute Vocals. Pan it to the left." beside a track named Atmos', () => {
        const atmos = createTrack({ id: 'track-mix-atmos', name: 'Atmos' });
        const result = compileAndBridge(
            'Mute Vocals. Pan it to the left.',
            [trackItem('muteTrack', mixVocals, { muted: true }), trackItem('setTrackPan', mixVocals, { pan: -50 })],
            [],
            { ...mixContext, tracks: [...mixContext.tracks, atmos] }
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixVocals.id]);
    });
});

describe('a negated skip verb includes what it names rather than protecting it', () => {
    it.each([
        "Lower Vocals and Drums by 3 dB, and don't skip Keys",
        'Lower Vocals and Drums by 3 dB without skipping Keys',
    ])('refuses no Keys cut as protected for "%s"', (prompt) => {
        const result = compileMix(prompt, [trackItem('setTrackGain', mixKeys, { deltaDb: -3 })]);

        expect(result.rejections.map((rejection) => rejection.reason)).not.toContain(PROTECTED_TRACK);
    });
});

describe('an instruction naming its own track before "that track" refers back to none', () => {
    it.each([
        'Turn Vocals down 3 dB. Then bypass the EQ on -- Keys, that track.',
        'Turn Vocals down 3 dB.    Bypass the EQ on Keys, that track.',
    ])('refuses the Vocals EQ for "%s"', (prompt) => {
        const result = compileMix(prompt, [bypassItem(mixVocalsEq, mixVocals.id)]);

        expect(targetsOf(result, 'deviceId')).not.toContain(mixVocalsEq.id);
        expect(result.rejections).not.toEqual([]);
    });
});

/** The mix, whose Reverb Bus holds the word "reverb", with a catalog offering a reverb, a delay and a synth. */
const effectContext: ProjectContext = {
    ...mixContext,
    availableDeviceTypes: [
        { id: 'builtin-eq', name: 'EQ' },
        { id: 'builtin-compressor', name: 'Compressor' },
        { id: 'builtin-reverb', name: 'Reverb' },
        { id: 'builtin-delay', name: 'Delay' },
        { id: 'builtin-synth', name: 'Synth' },
    ],
};

describe('the device an instruction adds or acts with states no track before its back-reference', () => {
    it.each([
        ['Mute Vocals. Add a reverb to it.', mixVocals, 'builtin-reverb'],
        ['Mute Keys. Add a synth to it.', mixKeys, 'builtin-synth'],
    ])('grounds "%s" on the track the first instruction names', (prompt, track, deviceType) => {
        const result = compileAndBridge(
            prompt,
            [trackItem('muteTrack', track, { muted: true }), addDeviceItem(track, deviceType)],
            [],
            effectContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track.id, track.id]);
    });

    it('grounds "Mute Vocals. Bypass the reverb on it." on the Vocals reverb', () => {
        const reverb = { id: 'device-mix-vocals-reverb', type: 'builtin-reverb', bypassed: false };
        const reverbVocals = { ...mixVocals, devices: [...mixVocals.devices, reverb] };
        const result = compileAndBridge(
            'Mute Vocals. Bypass the reverb on it.',
            [trackItem('muteTrack', reverbVocals, { muted: true }), bypassItem(reverb, reverbVocals.id)],
            [],
            {
                ...effectContext,
                tracks: effectContext.tracks.map((track) => (track.id === mixVocals.id ? reverbVocals : track)),
            }
        );

        expect(result.rejections).toEqual([]);
        expect(payloadTargets(result)).toEqual([mixVocals.id, reverb.id]);
    });

    it('never grounds the reverb on Vocals for "Mute Vocals. Add a reverb to it." beside a bus named Reverb', () => {
        const reverbBus = createTrack({ id: 'track-mix-reverb', name: 'Reverb', kind: 'bus' });
        const result = compileAndBridge(
            'Mute Vocals. Add a reverb to it.',
            [trackItem('muteTrack', mixVocals, { muted: true }), addDeviceItem(mixVocals, 'builtin-reverb')],
            [],
            { ...effectContext, tracks: [...effectContext.tracks, reverbBus] }
        );

        expect(targetsOf(result)).toEqual([mixVocals.id]);
        expect(result.rejections).toEqual([expect.objectContaining({ index: 1, name: 'addDevice' })]);
    });

    it.each([
        'Mute Keys. Set the strings volume to 75% so it sits better',
        'Mute Keys. Set the kick volume to 75% so it sits better',
    ])('refuses the Keys gain for "%s", whose role statement before "it" leaves no antecedent', (prompt) => {
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', mixKeys, { gain: 0.75 })],
            [],
            effectContext
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
    });
});

describe('a whole word of a track name before a back-reference states that track', () => {
    it.each([
        ['digits', 'Lead2Vox'],
        ['a capital', 'MainLead'],
    ])('refuses the Keys gain for "the lead" beside a track whose name %s split into words, as %s', (_split, name) => {
        const lead = createTrack({ id: 'track-mix-split-lead', name });
        const result = compileAndBridge(
            'Mute Keys. Set the lead volume to 75% so it sits better',
            [trackItem('setTrackGain', mixKeys, { gain: 0.75 })],
            [],
            { ...mixContext, tracks: [...mixContext.tracks, lead] }
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
    });
});

describe('a name fragment picks only tracks whose name has it as a word start', () => {
    it('refuses Launchpad for "turn down the pads by 3 dB"', () => {
        const { context, track } = namedTracksContext(['Warm Pad', 'Dark Pad', 'Launchpad']);
        const result = compileAndBridge('turn down the pads by 3 dB', [nameFragmentItem('pad', 3)], [], context);

        expect(targetsOf(result)).not.toContain(track('Launchpad').id);
        expect(result.rejections).not.toEqual([]);
    });

    it('refuses Bass Guitar for "turn down Bass Drum by 3 dB" with a "bass" fragment', () => {
        const { context, track } = namedTracksContext(['Bass Drum', 'Bass Guitar']);
        const result = compileAndBridge('turn down Bass Drum by 3 dB', [nameFragmentItem('bass', 2)], [], context);

        expect(targetsOf(result)).not.toContain(track('Bass Guitar').id);
        expect(result.rejections).not.toEqual([]);
    });
});

describe('a name inside a negation protects rather than states its track', () => {
    it.each([
        "set Vocals volume to 75% but don't touch Keys",
        'set Vocals volume to 75% and skip Keys',
        'set Vocals volume to 75%, skip Keys',
        'set Vocals volume to 75%, Keys should stay as is',
    ])('refuses the Keys selector in "%s"', (prompt) => {
        const result = compileMix(prompt, [trackItem('setTrackGain', mixKeys, { gain: 0.75 })]);

        expect(result.actions).toEqual([]);
        expect(authorityRefusals(result)).not.toEqual([]);
    });

    it('refuses the selected Keys for "set the first track volume to 75% so it sits better"', () => {
        const result = compileAndBridge(
            'set the first track volume to 75% so it sits better',
            [trackItem('setTrackGain', mixKeys, { gain: 0.75 })],
            [],
            { ...mixContext, selectedTrackId: mixKeys.id }
        );

        expect(result.actions).toEqual([]);
        expect(authorityRefusals(result)).not.toEqual([]);
    });
});

describe('a negated state verb protects only the state it names', () => {
    const keysGain = trackItem('setTrackGain', mixKeys, { gain: 0.75 });
    const mute = (track: ProjectTrack) => trackItem('muteTrack', track, { muted: true });
    const solo = (track: ProjectTrack) => trackItem('soloTrack', track, { soloed: true });

    it.each([
        ["set Keys volume to 75% and don't mute Keys", 'the Keys gain', true, keysGain],
        ["set Keys volume to 75% and don't mute Keys", 'the Keys mute', false, mute(mixKeys)],
        ["set Keys volume to 75% and don't solo Keys", 'the Keys gain', true, keysGain],
        ["set Keys volume to 75% and don't solo Keys", 'the Keys solo', false, solo(mixKeys)],
        ["set Keys volume to 75% and don't arm Keys", 'the Keys gain', true, keysGain],
        [
            "set Keys volume to 75% and don't arm Keys",
            'the Keys arm',
            false,
            trackItem('armTrack', mixKeys, { armed: true }),
        ],
        ["set Keys volume to 75% and don't bypass Keys", 'the Keys gain', true, keysGain],
        [
            "set Keys volume to 75% and don't bypass Keys",
            'the Keys EQ bypass',
            false,
            bypassItem(mixKeysEq, mixKeys.id),
        ],
        ["set Vocals volume to 75% and don't lock Keys", 'the Keys gain', false, keysGain],
        ["Don't mute Keys, mute Drums", 'the Keys mute', false, mute(mixKeys)],
        ["Don't mute Keys, mute Drums", 'the Drums mute', true, mute(mixDrums)],
        ["don't solo Keys, solo Bass", 'the Keys solo', false, solo(mixKeys)],
        ["don't solo Keys, solo Bass", 'the Bass solo', true, solo(mixBass)],
        ['do not change Keys, mute Drums', 'the Drums mute', false, mute(mixDrums)],
        ['do not change Keys, mute Drums', 'the Keys mute', false, mute(mixKeys)],
        ['do not mute Keys or Drums', 'the Keys mute', false, mute(mixKeys)],
        ['do not mute Keys or Drums', 'the Drums mute', false, mute(mixDrums)],
        ['Raise Drums by 2 dB, but do not change solo and mute for Keys', 'the Keys mute', false, mute(mixKeys)],
        ['Raise Drums by 2 dB, but do not change solo and mute for Keys', 'the Keys solo', false, solo(mixKeys)],
        ["don't change pan and mute for Keys", 'the Keys mute', false, mute(mixKeys)],
        ["don't mute and solo Keys", 'the Keys solo', false, solo(mixKeys)],
        ["don't mute and solo Keys", 'the Keys mute', false, mute(mixKeys)],
        ['do not mute, solo and arm Keys', 'the Keys arm', false, trackItem('armTrack', mixKeys, { armed: true })],
        ['do not mute, solo and arm Keys', 'the Keys solo', false, solo(mixKeys)],
        ["Don't mute Keys or solo Drums, mute Drums", 'the Drums mute', true, mute(mixDrums)],
        ["Don't mute Keys or solo Drums, mute Drums", 'the Drums solo', false, solo(mixDrums)],
        ["Don't mute Keys or solo Drums, mute Drums", 'the Keys mute', false, mute(mixKeys)],
        ["Don't mute Keys nor solo Drums, mute Drums", 'the Drums mute', true, mute(mixDrums)],
        ["Don't mute Keys nor solo Drums, mute Drums", 'the Drums solo', false, solo(mixDrums)],
        ["Don't mute Keys nor solo Drums, mute Drums", 'the Keys mute', false, mute(mixKeys)],
        ["Don't mute Keys, nor solo Drums, mute Drums", 'the Drums mute', true, mute(mixDrums)],
        ["Don't mute Keys, nor solo Drums, mute Drums", 'the Drums solo', false, solo(mixDrums)],
        ["Don't mute Keys, nor solo Drums, mute Drums", 'the Keys mute', false, mute(mixKeys)],
        ["Don't mute Drums or track 2, mute Vocals", 'the Vocals mute', true, mute(mixVocals)],
        ["Don't mute Drums or track 2, mute Vocals", 'the track 2 (Keys) mute', false, mute(mixKeys)],
        ["Don't mute Drums or track 2, mute Vocals", 'the Drums mute', false, mute(mixDrums)],
        [
            "don't mute Keys, change the Bass volume to -6 dB",
            'the Bass gain',
            true,
            trackItem('setTrackGain', mixBass, { gainDb: -6 }),
        ],
        ["don't mute Keys, change the Bass volume to -6 dB", 'the Keys mute', false, mute(mixKeys)],
        ["don't mute Keys, pan Bass 20% left", 'the Bass pan', true, trackItem('setTrackPan', mixBass, { pan: -20 })],
        [
            "don't solo Keys, change Bass volume to 50%",
            'the Bass gain',
            true,
            trackItem('setTrackGain', mixBass, { gain: 0.5 }),
        ],
    ])('"%s" with %s admitted: %s', (prompt, _label, admitted, item) => {
        const result = compileMix(prompt, [item]);

        expect({ actions: result.actions.length, refused: result.rejections.length > 0 }).toEqual({
            actions: admitted ? 1 : 0,
            refused: !admitted,
        });
    });

    it.each(["set Vocals volume to 75% and don't mute Keys", 'set Vocals volume to 75% and do not mute Keys'])(
        'refuses the Keys gain in "%s"',
        (prompt) => {
            const result = compileMix(prompt, [trackItem('setTrackGain', mixKeys, { gain: 0.75 })]);

            expect(result.actions).toEqual([]);
            expect(authorityRefusals(result)).not.toEqual([]);
        }
    );

    it.each([
        ["don't mute Keys", trackItem('muteTrack', mixKeys, { muted: true })],
        ["don't solo Keys", trackItem('soloTrack', mixKeys, { soloed: true })],
        ["don't bypass the Keys EQ", bypassItem(mixKeysEq, mixKeys.id)],
    ])('refuses the state change "%s" forbids', (prompt, item) => {
        const result = compileMix(prompt, [item]);

        expect(result.actions).toEqual([]);
        expect(result.rejections.map(({ name }) => name)).toEqual([item.name]);
    });

    it.each([
        ["Don't mute Keys nor solo Drums.", mute(mixKeys)],
        ["Don't mute Keys nor solo Drums.", solo(mixDrums)],
        ["Don't mute Keys, nor solo Drums.", mute(mixKeys)],
        ["Don't mute Keys, nor solo Drums.", solo(mixDrums)],
    ])('refuses the change "%s" forbids', (prompt, item) => {
        const result = compileMix(prompt, [item]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    it('grounds a state verb no negation governs in "set Vocals volume to 75% and solo Keys"', () => {
        const result = compileMix('set Vocals volume to 75% and solo Keys', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('soloTrack', mixKeys, { soloed: true }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixKeys.id]);
    });
});

describe('a negated state verb ends once it names its owner by the selection or by position', () => {
    const mute = (track: ProjectTrack) => trackItem('muteTrack', track, { muted: true });
    const solo = (track: ProjectTrack) => trackItem('soloTrack', track, { soloed: true });
    const keysSelected: ProjectContext = { ...mixContext, selectedTrackId: mixKeys.id };

    it.each([
        ["Don't mute this track, solo Drums.", mixDrums, solo(mixDrums)],
        ["Don't mute it, arm Bass", mixBass, trackItem('armTrack', mixBass, { armed: true })],
        ["Don't mute the selected track, mute Drums", mixDrums, mute(mixDrums)],
    ])('admits the instruction after "%s" with Keys selected', (prompt, track, item) => {
        const result = compileAndBridge(prompt, [item], [], keysSelected);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track.id]);
    });

    it('refuses the selected Keys mute in "Don\'t mute this track, solo Drums."', () => {
        const result = compileAndBridge("Don't mute this track, solo Drums.", [mute(mixKeys)], [], keysSelected);

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    it.each([
        ["Don't mute the second track, mute Drums", mixDrums, mute(mixDrums)],
        ["Mute Vocals and don't mute the second track.", mixVocals, mute(mixVocals)],
        ["Don't mute the second track, mute Vocals.", mixVocals, mute(mixVocals)],
        ["Don't mute the first track, solo Drums.", mixDrums, solo(mixDrums)],
    ])('admits the instruction beside the position in "%s"', (prompt, track, item) => {
        const result = compileMix(prompt, [item]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track.id]);
    });

    it('refuses the Keys mute "Don\'t mute the second track, mute Drums" forbids', () => {
        const result = compileMix("Don't mute the second track, mute Drums", [mute(mixKeys)]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });
});

describe('a negated state verb ends at a rest-of-mix, quantified or role-family owner', () => {
    it.each([
        ["Don't mute everything, solo Keys.", mixKeys, trackItem('soloTrack', mixKeys, { soloed: true })],
        ["Don't mute the rest, solo Keys.", mixKeys, trackItem('soloTrack', mixKeys, { soloed: true })],
        ["Don't mute the others, solo Keys.", mixKeys, trackItem('soloTrack', mixKeys, { soloed: true })],
        ["Don't mute all tracks, arm Keys.", mixKeys, trackItem('armTrack', mixKeys, { armed: true })],
        ["Don't mute all of the tracks, arm Keys.", mixKeys, trackItem('armTrack', mixKeys, { armed: true })],
        ["Don't mute any of the tracks, arm Keys.", mixKeys, trackItem('armTrack', mixKeys, { armed: true })],
        ["Don't mute every one of the tracks, arm Keys.", mixKeys, trackItem('armTrack', mixKeys, { armed: true })],
        ["Don't mute both tracks, arm Keys.", mixKeys, trackItem('armTrack', mixKeys, { armed: true })],
        ["Don't mute Keys, pan Drums.", mixDrums, trackItem('setTrackPan', mixDrums, { pan: -20 })],
    ])('admits the later instruction in "%s"', (prompt, track, item) => {
        const result = compileMix(prompt, [item]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track.id]);
    });

    it('admits the Bass DI mute after the family owner in "Don\'t mute the guitars, mute Bass DI."', () => {
        const result = compileAndBridge(
            "Don't mute the guitars, mute Bass DI.",
            [trackItem('muteTrack', bassDi, { muted: true })],
            [],
            roleContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([bassDi.id]);
    });
});

describe('a coordinated instruction after a negated state prohibition', () => {
    const panDrums = trackItem('setTrackPan', mixDrums, { pan: -20 });
    const soloDrums = trackItem('soloTrack', mixDrums, { soloed: true });
    const armDrums = trackItem('armTrack', mixDrums, { armed: true });
    const muteDrums = trackItem('muteTrack', mixDrums, { muted: true });

    it.each([
        ["Don't mute Keys, pan and solo Drums.", [panDrums, soloDrums]],
        ["Don't mute Keys, solo and arm Drums.", [soloDrums, armDrums]],
        ["Don't mute Keys, mute and solo Drums.", [muteDrums, soloDrums]],
    ])('admits both coordinated instructions in "%s"', (prompt, items) => {
        const result = compileMix(prompt, items);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixDrums.id, mixDrums.id]);
    });
});

describe('a non-state control word inside an ordinary prohibition', () => {
    it('refuses the prohibited pan in "don\'t change Keys, pan Drums"', () => {
        const result = compileMix("don't change Keys, pan Drums", [trackItem('setTrackPan', mixDrums, { pan: -20 })]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });
});

describe('a control list before a state instruction stays protected inside an ordinary prohibition', () => {
    it.each([
        ["don't change Keys, pan and solo Drums.", trackItem('setTrackPan', mixDrums, { pan: -20 })],
        ["don't change Keys, pan and solo Drums.", trackItem('soloTrack', mixDrums, { soloed: true })],
        ["don't change Keys, pan and mute Drums.", trackItem('muteTrack', mixDrums, { muted: true })],
        ["don't change Keys, pan and arm Drums.", trackItem('armTrack', mixDrums, { armed: true })],
        ["don't change Keys, the pan and solo Drums.", trackItem('soloTrack', mixDrums, { soloed: true })],
        ["don't change Keys, pan and both solo and mute Drums.", trackItem('muteTrack', mixDrums, { muted: true })],
    ])('refuses the protected Drums change in "%s"', (prompt, item) => {
        const result = compileMix(prompt, [item]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });
});

describe('a whole name is stated only where the request writes it whole (#5351)', () => {
    it('grounds only Bass DI for "set Bass DI volume to 50%" beside Bass', () => {
        const { context, track } = namedTracksContext(['Bass', 'Bass DI']);
        const result = compileAndBridge(
            'set Bass DI volume to 50%',
            [
                trackItem('setTrackGain', track('Bass'), { gain: 0.5 }),
                trackItem('setTrackGain', track('Bass DI'), { gain: 0.5 }),
            ],
            [],
            context
        );

        expect(targetsOf(result)).toEqual([track('Bass DI').id]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });

    it('refuses the Keys gain in "set Vocals volume to 75% but don\'t change Keys"', () => {
        const result = compileMix("set Vocals volume to 75% but don't change Keys", [
            trackItem('setTrackGain', mixKeys, { gain: 0.75 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(authorityRefusals(result)).not.toEqual([]);
    });
});

describe('a compiled pick is stated only by the instruction that asks for its change', () => {
    it('refuses a Keys gain for "set Vocals volume to 75% and mute Keys"', () => {
        const result = compileMix('set Vocals volume to 75% and mute Keys', [
            trackItem('setTrackGain', mixKeys, { gain: 0.75 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(authorityRefusals(result)).not.toEqual([]);
    });

    it('grounds the correctly paired "set Vocals volume to 75% and mute Keys"', () => {
        const result = compileMix('set Vocals volume to 75% and mute Keys', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
            trackItem('muteTrack', mixKeys, { muted: true }),
        ]);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixVocals.id, mixKeys.id]);
    });

    it('refuses a Keys gain for "set Vocals volume to 50% and rename Keys to Vocals"', () => {
        const result = compileMix('set Vocals volume to 50% and rename Keys to Vocals', [
            trackItem('setTrackGain', mixKeys, { gain: 0.5 }),
            trackItem('renameTrack', mixKeys, { name: 'Vocals' }),
        ]);

        expect(result.actions).not.toContainEqual(
            expect.objectContaining({ type: 'setTrackGain', payload: expect.objectContaining({ trackId: mixKeys.id }) })
        );
        expect(authorityRefusals(result)).not.toEqual([]);
    });

    it('refuses a Lead gain for "set Lead Vox volume to 75% and mute Lead"', () => {
        const { context, track } = namedTracksContext(['Lead Vox', 'Lead']);
        const result = compileAndBridge(
            'set Lead Vox volume to 75% and mute Lead',
            [trackItem('setTrackGain', track('Lead'), { gain: 0.75 })],
            [],
            context
        );

        expect(result.actions).toEqual([]);
        expect(authorityRefusals(result)).not.toEqual([]);
    });
});

describe('a singular pronoun reads back only the nearest earlier clause that names a track', () => {
    it.each([
        [
            'mute Keys and set Vocals volume to 75% so it sits better',
            [trackItem('muteTrack', mixKeys, { muted: true }), trackItem('setTrackGain', mixKeys, { gain: 0.75 })],
            [mixKeys.id],
        ],
        [
            'mute Keys and set Vocals volume to 50%, then pan it 20% left',
            [
                trackItem('muteTrack', mixKeys, { muted: true }),
                trackItem('setTrackGain', mixVocals, { gain: 0.5 }),
                trackItem('setTrackPan', mixKeys, { pan: -20 }),
            ],
            [mixKeys.id, mixVocals.id],
        ],
    ])('refuses the Keys call "%s" reads back no Keys for', (prompt, items, admitted) => {
        const result = compileMix(prompt, items);

        expect(targetsOf(result)).toEqual(admitted);
        expect(authorityRefusals(result)).not.toEqual([]);
    });

    it.each([
        [
            'mute Keys and set Vocals volume to 75% so it sits better',
            [trackItem('muteTrack', mixKeys, { muted: true }), trackItem('setTrackGain', mixVocals, { gain: 0.75 })],
            [mixKeys.id, mixVocals.id],
        ],
        [
            'mute Keys and set Vocals volume to 50%, then pan it 20% left',
            [
                trackItem('muteTrack', mixKeys, { muted: true }),
                trackItem('setTrackGain', mixVocals, { gain: 0.5 }),
                trackItem('setTrackPan', mixVocals, { pan: -20 }),
            ],
            [mixKeys.id, mixVocals.id, mixVocals.id],
        ],
    ])('grounds the correctly paired "%s"', (prompt, items, expected) => {
        const result = compileMix(prompt, items);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });
});

describe('an instruction naming no track reads the leading clause of its sentence that does', () => {
    it.each([
        ['On Vocals, set volume to 75%', [trackItem('setTrackGain', mixVocals, { gain: 0.75 })], [mixVocals.id]],
        ['For Vocals, set the volume to 75%', [trackItem('setTrackGain', mixVocals, { gain: 0.75 })], [mixVocals.id]],
        [
            'Vocals and Keys: set volume to 75%',
            [trackItem('setTrackGain', mixVocals, { gain: 0.75 }), trackItem('setTrackGain', mixKeys, { gain: 0.75 })],
            [mixVocals.id, mixKeys.id],
        ],
    ])('grounds "%s"', (prompt, items, expected) => {
        const result = compileMix(prompt, items);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });
});

function namedTrackGroupItem(names: readonly string[]): CompiledItem {
    return {
        id: 'group-named-tracks',
        name: 'createVcaGroup',
        arguments: { name: 'Rhythm' },
        selector: {
            targetArgument: 'trackIds',
            entity: 'track',
            match: { any: names.map((name) => ({ nameIncludes: name })) },
            quantity: { unit: 'targets', exactly: names.length },
        },
    };
}

describe('a compiled set is stated only by the instruction that asks for it', () => {
    it('refuses Keys in the group for "create VCA group for Vocals named Rhythm and mute Keys"', () => {
        const result = compileAndBridge(
            'create VCA group for Vocals named Rhythm and mute Keys',
            [namedTrackGroupItem(['Vocals', 'Keys'])],
            [vocals.id, keys.id]
        );

        expect(result.actions).toEqual([]);
        expect(authorityRefusals(result)).not.toEqual([]);
    });

    it('grounds the correctly named "create VCA group for Vocals and Drums named Rhythm and mute Keys"', () => {
        const result = compileAndBridge(
            'create VCA group for Vocals and Drums named Rhythm and mute Keys',
            [namedTrackGroupItem(['Vocals', 'Drums']), trackItem('muteTrack', keys, { muted: true })],
            [vocals.id, drums.id, keys.id]
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'createVcaGroup', payload: { name: 'Rhythm', trackIds: [vocals.id, drums.id] } },
            expect.objectContaining({ type: 'muteTrack', payload: expect.objectContaining({ trackId: keys.id }) }),
        ]);
    });
});

describe('an instruction naming no track reads the nearest earlier clause that names one', () => {
    it.each([
        ['Select Vocals and set the volume to 75%', [mixVocals]],
        ['Vocals and Keys:\nset volume to 75%', [mixVocals, mixKeys]],
        ['Vocals\nKeys\nset volume to 75%', [mixVocals, mixKeys]],
        ['I want Vocals louder. Set the volume to 75%.', [mixVocals]],
    ])('grounds "%s"', (prompt, tracks) => {
        const result = compileMix(
            prompt,
            tracks.map((track) => trackItem('setTrackGain', track, { gain: 0.75 }))
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(tracks.map((track) => track.id));
    });

    it('refuses Vocals for "Mute Vocals. Set Keys volume at 1:30 to 75%", whose other instruction names its track', () => {
        const result = compileMix('Mute Vocals. Set Keys volume at 1:30 to 75%', [
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
        ]);

        expect(targetsOf(result)).not.toContain(mixVocals.id);
        expect(authorityRefusals(result)).not.toEqual([]);
    });
});

describe('a name fragment picks a name holding it at a word start, a camel-case one included', () => {
    it.each([
        ['turn down the guitars by 3 dB', 'guitar', ['Guitar1', 'Guitar2']],
        ['turn down the bass by 3 dB', 'bass', ['BassGuitar']],
        ['turn down the guitar by 3 dB', 'guitar', ['BassGuitar']],
        ['turn down the pad by 3 dB', 'pad', ['Drum-pad']],
        ['turn down the DI by 3 dB', 'di', ['BassDI']],
        ['turn down the pad by 3 dB', 'pad', ['Launchpad Pad']],
    ])('grounds "%s" with a "%s" fragment for %j', (prompt, fragment, names) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(prompt, [nameFragmentItem(fragment, names.length)], [], context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(names.map((name) => track(name).id));
    });
});

describe('a "not" opening a coordinated part protects what it names', () => {
    it('refuses the protected Keys selector in "set Vocals volume to 75% and not Keys"', () => {
        const result = compileMix('set Vocals volume to 75% and not Keys', [
            trackItem('setTrackGain', mixKeys, { gain: 0.75 }),
        ]);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual(
            expect.objectContaining({ reason: 'Compiled target trackId is protected or excluded' })
        );
    });
});

describe('an instruction naming no track reads back one whole antecedent', () => {
    function gainItems(tracks: readonly ProjectTrack[], arguments_: Record<string, unknown>): CompiledItem[] {
        return tracks.map((track) => trackItem('setTrackGain', track, arguments_));
    }

    it.each([
        [
            'Mute Vocals and Keys, then pan them left',
            [trackItem('setTrackPan', mixVocals, { pan: -50 }), trackItem('setTrackPan', mixKeys, { pan: -50 })],
            [mixVocals.id, mixKeys.id],
        ],
        [
            'Solo Vocals and Keys, then turn down their volume by 3 dB',
            gainItems([mixVocals, mixKeys], { deltaDb: -3 }),
            [mixVocals.id, mixKeys.id],
        ],
        [
            '1. Bass\n2. Drums\nTurn down both by 3 dB',
            gainItems([mixBass, mixDrums], { deltaDb: -3 }),
            [mixBass.id, mixDrums.id],
        ],
        [
            '1) Bass\n2) Drums\nSet volume to 75%',
            gainItems([mixBass, mixDrums], { gain: 0.75 }),
            [mixBass.id, mixDrums.id],
        ],
        [
            'Bass & Drums\nKeys\nset volume to 75%',
            gainItems([mixBass, mixDrums, mixKeys], { gain: 0.75 }),
            [mixBass.id, mixDrums.id, mixKeys.id],
        ],
    ])('grounds "%s"', (prompt, items, expected) => {
        const result = compileMix(prompt, items);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });

    // The gain instruction refers back to nothing, so the Vocals the mute names is not its own.
    it('refuses the Vocals gain for "Mute Vocals, then set volume at 1:30 to 75%"', () => {
        const result = compileMix('Mute Vocals, then set volume at 1:30 to 75%', [
            trackItem('muteTrack', mixVocals, { muted: true }),
            trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
        ]);

        expect(targetsOf(result)).toEqual([mixVocals.id]);
        expect(authorityRefusals(result)).not.toEqual([]);
    });

    it('refuses the backing vocals a vocal-family pan reaches for "turn down the lead vocal by 3 dB and pan it 20% left"', () => {
        const result = compileAndBridge(
            'turn down the lead vocal by 3 dB and pan it 20% left',
            [
                roleItem(
                    'setTrackGain',
                    { deltaDb: -3 },
                    { targetArgument: 'trackId', entity: 'track', match: { all: [{ role: 'lead vocal' }] } },
                    1
                ),
                roleItem(
                    'setTrackPan',
                    { pan: -20 },
                    { targetArgument: 'trackId', entity: 'track', match: { all: [{ roleFamily: 'vocal' }] } },
                    3
                ),
            ],
            [],
            roleContext
        );

        expect(targetsOf(result)).not.toContain(backingVoxOne.id);
        expect(targetsOf(result)).not.toContain(backingVoxTwo.id);
        expect(authorityRefusals(result)).not.toEqual([]);
    });
});

describe('a fragment starts a word at a capital opening a lowercase run after capitals', () => {
    it.each([
        ['turn down the vox by 3 dB', 'vox', ['BGVox']],
        ['turn down the reverb by 3 dB', 'reverb', ['FXReverb']],
    ])('grounds "%s" with a "%s" fragment for %j', (prompt, fragment, names) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(prompt, [nameFragmentItem(fragment, names.length)], [], context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(names.map((name) => track(name).id));
    });
});

describe('text giving no instruction states the tracks of the instruction it follows', () => {
    it.each([
        ['Pan Vocals left. Same for Keys.', [trackItem('setTrackPan', mixKeys, { pan: -50 })], [mixKeys.id]],
        [
            'Turn down these tracks by 3 dB\nBass\nDrums',
            [trackItem('setTrackGain', mixBass, { deltaDb: -3 }), trackItem('setTrackGain', mixDrums, { deltaDb: -3 })],
            [mixBass.id, mixDrums.id],
        ],
    ])('grounds "%s"', (prompt, items, expected) => {
        const result = compileMix(prompt, items);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual(expected);
    });
});

describe('a name picks its track by the words a user types for it (#5395)', () => {
    it.each([
        ['set the kick volume to 75%', ['01 Kick', 'Vocals'], '01 Kick'],
        ['set Guitar2 volume to 75%', ['Guitar 2', 'Vocals'], 'Guitar 2'],
        ['set Bobs Guitar volume to 75%', ["Bob's Guitar", 'Vocals'], "Bob's Guitar"],
        ['set the kick volume to 75%', ['Kick', '01 Kick'], 'Kick'],
        ['set Guitar2 volume to 75%', ['Guitar', 'Guitar 2'], 'Guitar 2'],
    ])('grounds "%s" among %j for %s', (prompt, names, picked) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track(picked), { gain: 0.75 })],
            [],
            context
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([track(picked).id]);
    });

    it.each([
        ['set the kick volume to 75%', ['Kick', '01 Kick'], '01 Kick'],
        ['set Guitar2 volume to 75%', ['Guitar', 'Guitar 2'], 'Guitar'],
        ['set Guitar2 volume to 75%', ['Guitar', 'Vocals'], 'Guitar'],
        ['set 02 kick volume to 75%', ['01 Kick', 'Vocals'], '01 Kick'],
    ])('refuses "%s" among %j for %s, which it does not state', (prompt, names, picked) => {
        const { context, track } = namedTracksContext(names);
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track(picked), { gain: 0.75 })],
            [],
            context
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });
});

describe('a figure-led word before the words of an indexed name replaces its index (#5395)', () => {
    const indexed = namedTracksContext(['01 Kick', '02 Snare']);
    const setKick = trackItem('setTrackGain', indexed.track('01 Kick'), { gain: 0.75 });

    it.each([
        'set the 2nd kick volume to 75%',
        'set 02: kick volume to 75%',
        'set (02) kick volume to 75%',
        'set the second kick volume to 75%',
        'set track2 kick volume to 75%',
        'set kick 2 volume to 75%',
        'set kick two volume to 75%',
        'set kick track 2 volume to 75%',
        'set kick track two volume to 75%',
    ])('refuses a 01 Kick pick for "%s"', (prompt) => {
        const result = compileAndBridge(prompt, [setKick], [], indexed.context);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
    });

    it.each(['mute kick two', 'mute kick number 2', 'mute kick no. 2', 'mute kick track 2', 'mute kick track two'])(
        'refuses a 01 Kick mute for "%s"',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [trackItem('muteTrack', indexed.track('01 Kick'), { muted: true })],
                [],
                indexed.context
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections).toContainEqual({ index: 0, name: 'muteTrack', reason: UNGROUNDED_TRACK });
        }
    );

    it.each(['mute kick', 'mute the kick, no more'])(
        'grounds a 01 Kick mute for "%s", which states no figure',
        (prompt) => {
            const result = compileAndBridge(
                prompt,
                [trackItem('muteTrack', indexed.track('01 Kick'), { muted: true })],
                [],
                indexed.context
            );

            expect(result.rejections).toEqual([]);
            expect(targetsOf(result)).toEqual([indexed.track('01 Kick').id]);
        }
    );

    it.each([
        ['set kick 50% volume', { gain: 0.5 }],
        ['set kick 12.5% volume', { gain: 0.125 }],
        ['set kick -1.5 dB volume', { gainDb: -1.5 }],
        ['set kick -6db volume', { gainDb: -6 }],
    ])('grounds a 01 Kick pick for "%s", whose figure right after the words carries a value unit', (prompt, args) => {
        const result = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', indexed.track('01 Kick'), args)],
            [],
            indexed.context
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([indexed.track('01 Kick').id]);
    });

    it('grounds a 01 Kick pick for "set kick volume to 50%", since "volume" beside the name is no position word', () => {
        const result = compileAndBridge(
            'set kick volume to 50%',
            [trackItem('setTrackGain', indexed.track('01 Kick'), { gain: 0.5 })],
            [],
            indexed.context
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([indexed.track('01 Kick').id]);
    });

    it('grounds a 01 Kick pick for "set the kick track volume to 75%", whose number sign states no figure', () => {
        const result = compileAndBridge('set the kick track volume to 75%', [setKick], [], indexed.context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([indexed.track('01 Kick').id]);
    });

    it('grounds a 01 Kick pick for "set the kick volume to 75%", since neither word beside the name is a position word', () => {
        const result = compileAndBridge('set the kick volume to 75%', [setKick], [], indexed.context);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([indexed.track('01 Kick').id]);
    });
});

describe('the selected-track reference "it" beside a word read as a literal id never names the selected track', () => {
    it('refuses the selected track for "set it and keys volume to 50%" where keys is the id of the Lead track', () => {
        const lead = createTrack({ id: 'keys', name: 'Lead' });
        const keysTrack = createTrack({ id: 'track-keys-named', name: 'Keys' });
        const selected = createTrack({ id: 'track-selected', name: 'Vocals' });
        const context: ProjectContext = {
            ...projectContext,
            tracks: [lead, keysTrack, selected, master],
            selectedTrackId: selected.id,
        };
        const result = compileAndBridge(
            'set it and keys volume to 50%',
            [trackItem('setTrackGain', lead, { gain: 0.5 }), trackItem('setTrackGain', selected, { gain: 0.5 })],
            [],
            context
        );

        expect(targetsOf(result)).toEqual([lead.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
    });

    it('refuses the selected track for "set it and keys volume to 50%" where keys is both the id and the name of one track', () => {
        const keysTrack = createTrack({ id: 'keys', name: 'Keys' });
        const selected = createTrack({ id: 'track-selected', name: 'Vocals' });
        const context: ProjectContext = {
            ...projectContext,
            tracks: [keysTrack, selected, master],
            selectedTrackId: selected.id,
        };
        const result = compileAndBridge(
            'set it and keys volume to 50%',
            [trackItem('setTrackGain', keysTrack, { gain: 0.5 }), trackItem('setTrackGain', selected, { gain: 0.5 })],
            [],
            context
        );

        expect(targetsOf(result)).toEqual([keysTrack.id]);
        expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK }]);
    });
});

describe('a user-set device name states that device (#5450)', () => {
    const fixItVocals = createTrack({
        id: 'track-fix-it-vocals',
        name: 'Vocals',
        devices: [{ id: 'eq-fix-it', type: 'builtin-eq', name: 'Fix It EQ', bypassed: false }],
    });
    const plainKeys = createTrack({
        id: 'track-fix-it-keys',
        name: 'Keys',
        kind: 'midi',
        devices: [namedEq('eq-plain-keys')],
    });

    it.each([null, plainKeys.id])(
        'grounds only the Fix It EQ for "bypass the Fix It EQ" with %s selected',
        (selectedTrackId) => {
            const result = compileAndBridge('bypass the Fix It EQ', [bypassEqsItem([{ nameIncludes: 'EQ' }], 2)], [], {
                ...projectContext,
                tracks: [fixItVocals, plainKeys, master],
                selectedTrackId,
            });

            expect(targetsOf(result, 'deviceId')).toEqual(['eq-fix-it']);
            expect(result.rejections).toEqual([{ index: 1, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
        }
    );
    const fixItContext: ProjectContext = { ...projectContext, tracks: [fixItVocals, plainKeys, master] };

    it('grounds only the Keys EQ for "bypass the EQ on Keys"', () => {
        const result = compileAndBridge(
            'bypass the EQ on Keys',
            [bypassEqsItem([{ nameIncludes: 'EQ' }], 2)],
            [],
            fixItContext
        );

        expect(targetsOf(result, 'deviceId')).toEqual(['eq-plain-keys']);
        expect(result.rejections).toEqual([{ index: 0, name: 'bypassDevice', reason: UNAUTHORIZED_DEVICE }]);
    });

    it('grounds both EQs for "bypass every EQ"', () => {
        const result = compileAndBridge(
            'bypass every EQ',
            [bypassEqsItem([{ nameIncludes: 'EQ' }], 2)],
            [],
            fixItContext
        );

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result, 'deviceId')).toEqual(['eq-fix-it', 'eq-plain-keys']);
    });
});

describe('punctuation the name lacks breaks it only into a list of two or more siblings (#5450)', () => {
    it.each([
        ['set kick/snare/room volume to 50%', ['Kick', 'Snare', 'Kick/Snare', 'Kick Snare Room'], 'Kick Snare Room'],
    ])('grounds "%s" among %j for %s and refuses every sibling', (prompt, names, picked) => {
        const { context, track } = namedTracksContext(names);
        const grounded = compileAndBridge(
            prompt,
            [trackItem('setTrackGain', track(picked), { gain: 0.5 })],
            [],
            context
        );
        expect(grounded.rejections).toEqual([]);
        expect(targetsOf(grounded)).toEqual([track(picked).id]);

        for (const sibling of names.filter((name) => name !== picked)) {
            const refused = compileAndBridge(
                prompt,
                [trackItem('setTrackGain', track(sibling), { gain: 0.5 })],
                [],
                context
            );
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toContainEqual({ index: 0, name: 'setTrackGain', reason: UNAUTHORIZED_TRACK });
        }
    });
});

describe('a figure stated before every track of a coordinated pair is read for each', () => {
    it.each(['set the volume to 75% on Vocals and Drums', 'set Vocals volume to 75% and Drums'])(
        'grounds both gains for "%s"',
        (prompt) => {
            const result = compileMix(prompt, [
                trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
                trackItem('setTrackGain', mixDrums, { gain: 0.75 }),
            ]);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.payload)).toEqual([
                expect.objectContaining({ trackId: mixVocals.id, gain: 0.75 }),
                expect.objectContaining({ trackId: mixDrums.id, gain: 0.75 }),
            ]);
        }
    );

    // A call reading no figure admits any value, so only a figure the request does not state shows that each
    // member reads the one before the list.
    it.each(['set the volume to 75% on Vocals and Drums', 'set Vocals volume to 75% and Drums'])(
        'refuses a Drums gain other than the stated figure in "%s"',
        (prompt) => {
            const result = compileMix(prompt, [
                trackItem('setTrackGain', mixVocals, { gain: 0.75 }),
                trackItem('setTrackGain', mixDrums, { gain: 0.6 }),
            ]);

            expect(result.rejections).toEqual([
                { index: 1, name: 'setTrackGain', reason: 'Provider value gain does not match the user request' },
            ]);
            expect(targetsOf(result)).toEqual([mixVocals.id]);
        }
    );
});

const vcaStateContext: ProjectContext = {
    ...mixContext,
    vcaGroups: [
        {
            id: 'vca-mix-strings',
            name: 'Strings',
            gain: 1,
            muted: false,
            trackIds: [mixKeys.id, mixBass.id],
        },
    ],
};

describe('a VCA member states its own control in a state-verb prohibition', () => {
    it("refuses solo Keys when 'solo Strings' is prohibited", () => {
        const result = compileAndBridge(
            "don't mute Strings or solo Strings, solo Keys",
            [trackItem('soloTrack', mixKeys, { soloed: true })],
            [],
            vcaStateContext
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    it.each([
        ["don't mute Keys or Strings or solo Bass, solo Keys", trackItem('soloTrack', mixKeys, { soloed: true })],
        ["don't mute Keys or Strings or arm Bass, arm Keys", trackItem('armTrack', mixKeys, { armed: true })],
    ])('admits a control that only the VCA-bound clause leaves allowed in "%s"', (prompt, item) => {
        const result = compileAndBridge(prompt, [item], [], vcaStateContext);

        expect(result.rejections).toEqual([]);
        expect(targetsOf(result)).toEqual([mixKeys.id]);
    });

    it('refuses mute Drums when a member names Drums and the Strings VCA together', () => {
        const result = compileAndBridge(
            "don't mute Drums/Strings, mute Drums",
            [trackItem('muteTrack', mixDrums, { muted: true })],
            [],
            vcaStateContext
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });
});
