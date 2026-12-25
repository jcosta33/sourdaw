import { describe, expect, it } from 'vitest';

import { type CreativeRequestAuthority } from '../../../models/CreativeInterpretation';
import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { type ToolCallResult } from '../../../transformers/toolCallParser';
import { compileArbitraryCommandList } from '../../compileArbitraryCommandList';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { getSpentCreationBudgetReason } from '../creativeAuthorityReasons';

const RADIO_PROMPT = 'make it sound like a radio';

/** Names a direction for the gain and no figure for it, which is what the creative route decides. */
const QUIETER_RADIO_PROMPT = 'make the Guitar quieter and more distant, like an old radio';

const guitarTrack: ProjectContextTrack = {
    id: 'guitar',
    name: 'Guitar',
    kind: 'audio',
    muted: false,
    soloed: false,
    soloSafe: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    automationMode: 'read',
    clipCount: 1,
    deviceCount: 1,
    clips: [{ id: 'guitar-clip-1', name: 'Guitar Take', type: 'audio', startBeat: 0, endBeat: 16, noteCount: 0 }],
    devices: [
        {
            id: 'guitar-eq-1',
            type: 'eq',
            bypassed: false,
            parameters: [
                { id: 'gain', name: 'Gain', type: 'float', value: 0, minValue: -12, maxValue: 12, unit: 'dB' },
            ],
        },
    ],
};

const bassTrack: ProjectContextTrack = {
    id: 'bass',
    name: 'Bass',
    kind: 'audio',
    muted: false,
    soloed: false,
    soloSafe: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    automationMode: 'read',
    clipCount: 0,
    deviceCount: 0,
    clips: [],
    devices: [],
};

const context: ProjectContext = {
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
    availableDeviceTypes: [
        { id: 'radio-filter', name: 'Radio Filter' },
        { id: 'compressor', name: 'Compressor' },
    ],
    tracks: [guitarTrack, bassTrack],
    selectedTrackId: 'guitar',
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

/**
 * Two published device types share one display name, so a provider naming that name matches several
 * and the creative acceptance defers to the ordinary rule that refuses it.
 */
const ambiguousDeviceTypeContext: ProjectContext = {
    ...context,
    availableDeviceTypes: [
        { id: 'radio-filter', name: 'Radio Filter' },
        { id: 'radio-filter-vintage', name: 'Radio Filter' },
    ],
};

/** A brightness parameter with a baseline, so a stated direction has something to move away from. */
const brightnessContext: ProjectContext = {
    ...context,
    tracks: [
        {
            ...guitarTrack,
            deviceCount: 2,
            devices: [
                ...guitarTrack.devices,
                {
                    id: 'guitar-filter-1',
                    type: 'filter',
                    bypassed: false,
                    parameters: [
                        {
                            id: 'brightness',
                            name: 'Brightness',
                            type: 'float',
                            value: 0.6,
                            minValue: 0,
                            maxValue: 1,
                            unit: '',
                        },
                    ],
                },
            ],
        },
        bassTrack,
    ],
};

const twoFilterBrightnessContext: ProjectContext = {
    ...brightnessContext,
    tracks: [
        brightnessContext.tracks[0]!,
        {
            ...bassTrack,
            deviceCount: 1,
            devices: [
                {
                    id: 'bass-filter-1',
                    type: 'filter',
                    bypassed: false,
                    parameters: [
                        {
                            id: 'cutoff',
                            name: 'Cutoff',
                            type: 'float',
                            value: 0.5,
                            minValue: 0,
                            maxValue: 1,
                            unit: '',
                        },
                    ],
                },
            ],
        },
    ],
};

function buildAuthority(overrides: Partial<CreativeRequestAuthority> = {}): CreativeRequestAuthority {
    return {
        schemaVersion: 1,
        authorityId: 'creative-authority-1',
        catalogId: 'creative-catalog-1',
        requestDigest: 'request-digest-1',
        revision: 'revision-1',
        selection: { trackId: 'guitar', clipId: null, clipIds: [], activeView: 'arrange' },
        mode: 'edit',
        targets: [
            {
                provenance: 'contextual-selection',
                objectType: 'track',
                objectIds: ['guitar'],
                parentTrackId: null,
            },
        ],
        editDimensions: ['processing'],
        prohibitions: [],
        creationSlots: [{ objectType: 'device', parentObjectId: 'guitar', budget: 4 }],
        uncertainty: 'none',
        ...overrides,
    };
}

function bridge(input: {
    calls: readonly ToolCallResult[];
    creativeAuthority?: CreativeRequestAuthority;
    projectContext?: ProjectContext;
    prompt?: string;
}) {
    return bridgeGroundedLlmToolCalls({
        calls: input.calls,
        context: input.projectContext ?? context,
        prompt: input.prompt ?? RADIO_PROMPT,
        ...(input.creativeAuthority === undefined ? {} : { creativeAuthority: input.creativeAuthority }),
    });
}

const VALUE_MISMATCH_REASON = 'Provider value value does not match the user request';

describe('literal controls beside creative intent', () => {
    it.each([
        { prompt: 'set tempo to 96 bpm', call: { name: 'setTempo', arguments: { bpm: 96 } } },
        { prompt: 'mute Guitar', call: { name: 'muteTrack', arguments: { trackId: 'guitar', muted: true } } },
    ])('never lets $call.name write through a read-only authority', ({ prompt, call }) => {
        const result = bridge({
            prompt,
            calls: [call],
            creativeAuthority: buildAuthority({
                mode: 'read-only',
                targets: [],
                editDimensions: [],
                creationSlots: [],
            }),
        });
        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([{ name: call.name, reason: expect.stringContaining('read-only') }]);
    });

    it('grounds an explicitly requested mute through its ordinary target rules beside a creative gain edit', () => {
        const result = bridge({
            prompt: 'mute Bass and make Guitar quieter',
            calls: [
                { name: 'muteTrack', arguments: { trackId: 'bass', muted: true } },
                { name: 'setTrackGain', arguments: { trackId: 'guitar', gain: 0.6 } },
            ],
            creativeAuthority: buildAuthority(),
        });
        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'muteTrack', payload: { trackId: 'bass', muted: true } },
            { type: 'setTrackGain', payload: { trackId: 'guitar', gain: 0.6 } },
        ]);
    });

    it.each(['make Guitar quieter', 'mute Guitar and make Guitar quieter'])(
        'refuses an ungrounded Bass mute beside %s',
        (prompt) => {
            const result = bridge({
                prompt,
                calls: [{ name: 'muteTrack', arguments: { trackId: 'bass', muted: true } }],
                creativeAuthority: buildAuthority(),
            });
            expect(result.actions).toEqual([]);
            expect(result.rejections).toMatchObject([{ name: 'muteTrack' }]);
        }
    );
});

function bridgeBrightness(prompt: string, value: number) {
    return bridge({
        calls: [
            { name: 'setDeviceParameter', arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value } },
        ],
        creativeAuthority: buildAuthority(),
        projectContext: brightnessContext,
        prompt,
    });
}

function expectBrightnessGrounded(prompt: string, value: number): void {
    const result = bridgeBrightness(prompt, value);

    expect(result.rejections).toEqual([]);
    expect(result.actions).toMatchObject([
        { type: 'setDeviceParameter', payload: { deviceId: 'guitar-filter-1', paramId: 'brightness', value } },
    ]);
}

function expectBrightnessRejected(prompt: string, value: number): void {
    const result = bridgeBrightness(prompt, value);

    expect(result.actions).toEqual([]);
    expect(result.rejections).toMatchObject([{ name: 'setDeviceParameter', reason: VALUE_MISMATCH_REASON }]);
}

function bridgeTwoFilterBrightness(prompt: string, value: number) {
    return bridge({
        calls: [
            { name: 'setDeviceParameter', arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value } },
        ],
        creativeAuthority: buildAuthority(),
        projectContext: twoFilterBrightnessContext,
        prompt,
    });
}

function expectTwoFilterBrightnessGrounded(prompt: string, value: number): void {
    const result = bridgeTwoFilterBrightness(prompt, value);

    expect(result.rejections).toEqual([]);
    expect(result.actions).toMatchObject([
        { type: 'setDeviceParameter', payload: { deviceId: 'guitar-filter-1', paramId: 'brightness', value } },
    ]);
}

function expectTwoFilterBrightnessRejected(prompt: string, value: number): void {
    const result = bridgeTwoFilterBrightness(prompt, value);

    expect(result.actions).toEqual([]);
    expect(result.rejections).toMatchObject([{ name: 'setDeviceParameter', reason: VALUE_MISMATCH_REASON }]);
}

const addRadioFilter: ToolCallResult = {
    name: 'addDevice',
    arguments: { trackId: 'guitar', deviceType: 'radio-filter' },
};

/** A request whose creation evidence opens the plan-created object route for the whole batch. */
const BAND_PROMPT = 'create a blues song with a full band';

const PROJECT_REVISION = 'revision-1';

/** The slot the interpretation catalog publishes for tracks a batch creates under its own authority. */
const TRACK_CREATION_SLOT = { objectType: 'track', parentObjectId: null, budget: 4 } as const;

/** What the authority answers to a command that rearranges a project it was admitted to process. */
const ARRANGEMENT_REFUSAL_REASON = 'Creative authority does not cover the arrangement edit dimension';

/** A plan carrying the objective and scope the compiler needs before it emits bridge evidence. */
const bandPlan = {
    semantic: { classification: 'complex', uncertainty: [] },
    objective: 'Lay out the tracks a full band needs, all of them created by this batch.',
    constraints: ['Leave every object the project already holds unchanged.'],
    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
    capabilityIds: [],
    assetIds: [],
    alternatives: [],
    validationStrategy: ['Validate that every created track carries the name its item declared.'],
    stoppingConditions: ['Stop if a track cannot be created.'],
};

const BAND_TRACK_NAMES = ['Blues Drums', 'Blues Bass', 'Blues Rhythm', 'Blues Lead', 'Blues Keys'];

/** Bound `addTrack` items with distinct names, which is what the plan-created route admits. */
function addTrackItems(count: number): Record<string, unknown>[] {
    return BAND_TRACK_NAMES.slice(0, count).map((name, index) => ({
        id: `make-${String(index)}`,
        name: 'addTrack',
        arguments: { name, kind: 'midi', binding: `band-${String(index)}` },
    }));
}

/**
 * Compiles a bound-creation proposal under a create-mode authority and grounds it, so the batch the
 * bridge reads is the one the compiler actually produced for that authority rather than a hand-built
 * command list the evidence would refuse.
 */
function bridgeBandProposal(input: { creationSlots: CreativeRequestAuthority['creationSlots']; itemCount: number }) {
    const creativeAuthority = buildAuthority({
        mode: 'create',
        targets: [],
        creationSlots: input.creationSlots,
    });
    const compiled = compileArbitraryCommandList({
        calls: [
            {
                name: 'command.batch.propose',
                arguments: { plan: bandPlan, list: { schemaVersion: 1, items: addTrackItems(input.itemCount) } },
            },
        ],
        context,
        creativeAuthority,
        revision: PROJECT_REVISION,
    });
    if (compiled.status === 'rejected') {
        throw new TypeError(compiled.reason);
    }
    if (compiled.compilerEvidence === undefined) {
        throw new TypeError('Expected the compiled proposal to carry bridge evidence');
    }
    return bridgeGroundedLlmToolCalls({
        calls: compiled.compilerEvidence.commands,
        compilerEvidence: compiled.compilerEvidence,
        context,
        creativeAuthority,
        projectRevision: PROJECT_REVISION,
        prompt: BAND_PROMPT,
    });
}

/** A request that asks for one track and for processing on it, naming no object the project holds. */
const SYNTH_PROMPT = 'add a synth track with a radio filter';

/** The slot the catalog publishes for a device hanging under a track the same batch creates. */
const NESTED_DEVICE_SLOT = {
    objectType: 'device',
    parentObjectId: null,
    parentCreatedObjectType: 'track',
    budget: 4,
} as const;

/** The slot the catalog publishes for a clip hanging under a track the same batch creates. */
const NESTED_CLIP_SLOT = {
    objectType: 'clip',
    parentObjectId: null,
    parentCreatedObjectType: 'track',
    budget: 8,
} as const;

const SYNTH_DEVICE_PARAM_ID = 'gain';
const SYNTH_DEVICE_PARAM_VALUE = -6;

/**
 * A device a plan item may bind is typed from the published descriptor's own parameters, so the
 * filter this proposal creates carries the write contract a later item's setting is checked against.
 */
const createdDeviceContext: ProjectContext = {
    ...context,
    availableDeviceTypes: [
        {
            id: 'radio-filter',
            name: 'Radio Filter',
            parameters: [
                {
                    id: SYNTH_DEVICE_PARAM_ID,
                    name: 'Gain',
                    type: 'float',
                    value: 0,
                    minValue: -12,
                    maxValue: 12,
                    unit: 'dB',
                },
            ],
        },
        { id: 'compressor', name: 'Compressor' },
    ],
};

const synthPlan = {
    semantic: { classification: 'complex', uncertainty: [] },
    objective: 'Add one synth track this batch creates and put a radio filter on it.',
    constraints: ['Leave every object the project already holds unchanged.'],
    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
    capabilityIds: [],
    assetIds: [],
    alternatives: [],
    validationStrategy: ['Validate that the filter lands on the track this batch creates.'],
    stoppingConditions: ['Stop if the track cannot be created.'],
};

const synthTrackItem = {
    id: 'make-synth',
    name: 'addTrack',
    arguments: { name: 'Synth', kind: 'midi', binding: 'synth' },
};

function radioFilterItems(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_entry, index) => ({
        id: `add-radio-${String(index)}`,
        name: 'addDevice',
        arguments: { trackId: '$synth', deviceType: 'radio-filter', binding: `radio-${String(index)}` },
        dependsOn: ['make-synth'],
    }));
}

function synthClipItems(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_entry, index) => ({
        id: `add-clip-${String(index)}`,
        name: 'addClip',
        arguments: {
            trackId: '$synth',
            startBeat: index * 4,
            endBeat: index * 4 + 4,
            name: `Verse ${String(index)}`,
        },
        dependsOn: ['make-synth'],
    }));
}

/** The identity an earlier accepted batch stamped on a track that is now part of the project. */
const STAMPED_TRACK_ID = 'track-ai-11111111-1111-4111-8111-111111111111';

const STAMPED_TRACK_NAME = 'Old Synth';

const stampedTrackContext: ProjectContext = {
    ...createdDeviceContext,
    tracks: [...createdDeviceContext.tracks, { ...bassTrack, id: STAMPED_TRACK_ID, name: STAMPED_TRACK_NAME }],
};

/**
 * Compiles a proposal that creates one track and works inside it, then grounds it, so the batch the
 * bridge reads is the one the compiler produced for this authority.
 */
function bridgeSynthProposal(input: {
    creationSlots: CreativeRequestAuthority['creationSlots'];
    items: ReadonlyArray<Record<string, unknown>>;
    projectContext?: ProjectContext;
}) {
    const proposalContext = input.projectContext ?? createdDeviceContext;
    const creativeAuthority = buildAuthority({
        mode: 'create',
        targets: [],
        editDimensions: ['processing', 'arrangement'],
        creationSlots: input.creationSlots,
    });
    const compiled = compileArbitraryCommandList({
        calls: [
            {
                name: 'command.batch.propose',
                arguments: { plan: synthPlan, list: { schemaVersion: 1, items: [...input.items] } },
            },
        ],
        context: proposalContext,
        creativeAuthority,
        revision: PROJECT_REVISION,
    });
    if (compiled.status === 'rejected') {
        throw new TypeError(compiled.reason);
    }
    if (compiled.compilerEvidence === undefined) {
        throw new TypeError('Expected the compiled proposal to carry bridge evidence');
    }
    return bridgeGroundedLlmToolCalls({
        calls: compiled.compilerEvidence.commands,
        compilerEvidence: compiled.compilerEvidence,
        context: proposalContext,
        creativeAuthority,
        projectRevision: PROJECT_REVISION,
        prompt: SYNTH_PROMPT,
    });
}

describe('creative authority grounding in the tool-call bridge', () => {
    it('refuses a device the request never named when the run carries no authority', () => {
        const result = bridge({ calls: [addRadioFilter] });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'addDevice', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it('grounds the same device once the admitted authority covers the track and the dimension', () => {
        const result = bridge({ calls: [addRadioFilter], creativeAuthority: buildAuthority() });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'addDevice', payload: { trackId: 'guitar', deviceType: 'radio-filter' } },
        ]);
    });

    it('refuses the same device when the request withdrew the change it described', () => {
        const result = bridge({
            calls: [addRadioFilter],
            creativeAuthority: buildAuthority(),
            prompt: "add something that makes the Guitar sound like a radio, but don't apply the change",
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'addDevice', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it('refuses the same device when the request withdrew the change without naming this command', () => {
        const result = bridge({
            calls: [addRadioFilter],
            creativeAuthority: buildAuthority(),
            prompt: 'make it sound like a radio, but never mind, leave it unchanged',
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'addDevice', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it('refuses the same device when the request phrased this command negatively', () => {
        const result = bridge({
            calls: [addRadioFilter],
            creativeAuthority: buildAuthority(),
            prompt: "make it sound like a radio, but don't add any devices",
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'addDevice', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it('refuses a gain that contradicts the direction the request stated without a number', () => {
        const result = bridge({
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'guitar', gain: 1 } }],
            creativeAuthority: buildAuthority(),
            prompt: QUIETER_RADIO_PROMPT,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'setTrackGain', reason: 'Provider value gain does not match the user request' },
        ]);
    });

    it('refuses a clip gain the ordinary route requires the request to state a number for', () => {
        const result = bridge({
            calls: [{ name: 'setClipGain', arguments: { clipId: 'guitar-clip-1', gain: 0.5 } }],
            prompt: 'set Guitar Take clip volume to taste',
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'setClipGain', reason: 'Provider value gain does not match the user request' },
        ]);
    });

    it('grounds that same clip gain once the admitted authority covers the clip', () => {
        const result = bridge({
            calls: [{ name: 'setClipGain', arguments: { clipId: 'guitar-clip-1', gain: 0.5 } }],
            creativeAuthority: buildAuthority(),
            prompt: 'set Guitar Take clip volume to taste',
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'setClipGain', payload: { clipId: 'guitar-clip-1', gain: 0.5 } },
        ]);
    });

    it('grounds a parameter value the request never stated', () => {
        const result = bridge({
            calls: [{ name: 'setDeviceParameter', arguments: { deviceId: 'guitar-eq-1', paramId: 'gain', value: 4 } }],
            creativeAuthority: buildAuthority(),
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'setDeviceParameter', payload: { deviceId: 'guitar-eq-1', paramId: 'gain', value: 4 } },
        ]);
    });

    it('refuses a parameter value that moves against the direction the request stated for that parameter', () => {
        const result = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.8 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'make it darker, lower the brightness and boost the gain',
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'setDeviceParameter', reason: 'Provider value value does not match the user request' },
        ]);
    });

    it('grounds a parameter value that obeys the direction stated for that parameter, ignoring a direction stated for another', () => {
        const withoutAuthority = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 },
                },
            ],
            projectContext: brightnessContext,
            prompt: 'make it darker, lower the brightness and boost the gain',
        });

        expect(withoutAuthority.actions).toEqual([]);

        const result = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'make it darker, lower the brightness and boost the gain',
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'setDeviceParameter', payload: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 } },
        ]);
    });

    it('reads a direction from a clause naming nothing that follows the clause naming the device', () => {
        const rejected = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.8 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'the filter is too much, turn down',
        });

        expect(rejected.actions).toEqual([]);
        expect(rejected.rejections).toMatchObject([
            { name: 'setDeviceParameter', reason: 'Provider value value does not match the user request' },
        ]);

        const grounded = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'the filter is too much, turn down',
        });

        expect(grounded.rejections).toEqual([]);
        expect(grounded.actions).toMatchObject([
            { type: 'setDeviceParameter', payload: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 } },
        ]);
    });

    it('refuses both directions when the whole scope states an increase and a decrease and names neither target', () => {
        const higher = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.8 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'turn up a little, no wait, turn down',
        });

        expect(higher.actions).toEqual([]);
        expect(higher.rejections).toMatchObject([
            { name: 'setDeviceParameter', reason: 'Provider value value does not match the user request' },
        ]);

        const lower = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'turn up a little, no wait, turn down',
        });

        expect(lower.actions).toEqual([]);
        expect(lower.rejections).toMatchObject([
            { name: 'setDeviceParameter', reason: 'Provider value value does not match the user request' },
        ]);
    });

    it('reads a decrease from a clause naming only the device when no clause names the parameter', () => {
        const rejected = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.8 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'the filter is too bright, lower it',
        });

        expect(rejected.actions).toEqual([]);
        expect(rejected.rejections).toMatchObject([
            { name: 'setDeviceParameter', reason: 'Provider value value does not match the user request' },
        ]);

        const grounded = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'the filter is too bright, lower it',
        });

        expect(grounded.rejections).toEqual([]);
        expect(grounded.actions).toMatchObject([
            { type: 'setDeviceParameter', payload: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 } },
        ]);
    });

    it('reads a decrease from the ordinary "turn it down" phrasing', () => {
        const rejected = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.8 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'the filter is too much, turn it down',
        });

        expect(rejected.actions).toEqual([]);
        expect(rejected.rejections).toMatchObject([
            { name: 'setDeviceParameter', reason: 'Provider value value does not match the user request' },
        ]);

        const grounded = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'the filter is too much, turn it down',
        });

        expect(grounded.rejections).toEqual([]);
        expect(grounded.actions).toMatchObject([
            { type: 'setDeviceParameter', payload: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.3 } },
        ]);
    });

    it('reads a decrease from the "turn ... down" phrasing across the parameter it names', () => {
        const prompt = 'turn the brightness down';

        expectBrightnessRejected(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('reads an increase from the "turn ... up" phrasing across the device and parameter it names', () => {
        const prompt = 'turn the filter brightness up a little';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessRejected(prompt, 0.3);
    });

    it('ignores a direction stated in a clause naming another parameter', () => {
        const prompt = 'the filter needs work, and lower the gain';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('keeps an anaphoric direction with the object its preceding clause named', () => {
        const prompt = 'the eq is harsh, turn it down, and give the filter some sparkle';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('reads an increase from a clause naming this device, ignoring a decrease stated for another track', () => {
        const prompt = 'lower the bass, and turn the filter up a touch';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessRejected(prompt, 0.3);
    });

    it('attributes a later clause naming this device back to it after a clause naming another device', () => {
        const prompt = 'the eq is harsh, turn it down, and the filter is dull, turn it up';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessRejected(prompt, 0.3);
    });

    it('reads an increase from a clause naming nothing that follows the clause naming the device', () => {
        const prompt = 'the filter is dull, turn it up';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessRejected(prompt, 0.3);
    });

    it('attributes a clause naming both this device and another device to this device', () => {
        const prompt = 'lower the filter more than the eq';

        expectBrightnessRejected(prompt, 0.9);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('attributes a clause naming this device owner track over another track it also names', () => {
        const prompt = 'the guitar is too bright compared to the bass, turn it down';

        expectBrightnessRejected(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('attributes a same-type device clause to another track when naming that track over this device', () => {
        const prompt = 'lower the bass filter, and raise the guitar filter';

        expectTwoFilterBrightnessGrounded(prompt, 0.8);
        expectTwoFilterBrightnessRejected(prompt, 0.3);
    });

    it('attributes a same-type device clause to this device when naming this track over another track', () => {
        const prompt = 'lower the guitar filter, and raise the bass filter';

        expectTwoFilterBrightnessGrounded(prompt, 0.3);
        expectTwoFilterBrightnessRejected(prompt, 0.8);
    });

    it('attributes a clause naming another device over the owner track it also names', () => {
        const prompt = 'lower the guitar eq, and raise the brightness';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessRejected(prompt, 0.3);
    });

    it('attributes a clause naming this device by id', () => {
        const prompt = 'turn guitar-filter-1 down';

        expectBrightnessRejected(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('reads a direction from a clause naming this parameter even after a clause naming another one', () => {
        const prompt = 'lower the gain, and raise the brightness';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessRejected(prompt, 0.3);
    });

    it('does not bind the "turn" direction to a particle from a trailing purpose clause', () => {
        const prompt = 'the filter is too much, turn it down to clean up the mix';

        expectBrightnessRejected(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('states no direction when the only "up"/"down" token sits past a "to" purpose clause', () => {
        const prompt = 'turn it on to warm up the mix';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it("stops the turn direction gap at a particle, not a later phrasal verb's particle", () => {
        const prompt = 'turn it down while building up the mix';

        expectBrightnessRejected(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('states no direction when the gap cap stops the reach to a distant "up" token', () => {
        const prompt = 'turn it on while the mix opens up';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessGrounded(prompt, 0.3);
    });

    it('reads an increase from the "boost" phrase', () => {
        const prompt = 'boost the brightness';

        expectBrightnessGrounded(prompt, 0.8);
        expectBrightnessRejected(prompt, 0.3);
    });

    it('grounds a bypass intent the request never phrased', () => {
        const result = bridge({
            calls: [{ name: 'bypassDevice', arguments: { deviceId: 'guitar-eq-1', bypassed: true } }],
            creativeAuthority: buildAuthority(),
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'bypassDevice', payload: { deviceId: 'guitar-eq-1', bypassed: true } },
        ]);
    });

    it('still refuses a value that contradicts a number the request stated', () => {
        const result = bridge({
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'guitar', gain: 0.3 } }],
            creativeAuthority: buildAuthority(),
            prompt: `${RADIO_PROMPT} at 0.5`,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'setTrackGain', reason: 'Provider value gain does not match the user request' },
        ]);
    });

    it('grounds the value the request stated', () => {
        const result = bridge({
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'guitar', gain: 0.5 } }],
            creativeAuthority: buildAuthority(),
            prompt: `${RADIO_PROMPT} at 0.5`,
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([{ type: 'setTrackGain', payload: { trackId: 'guitar', gain: 0.5 } }]);
    });

    it('refuses a device type that matches several published types', () => {
        const result = bridge({
            calls: [{ name: 'addDevice', arguments: { trackId: 'guitar', deviceType: 'Radio Filter' } }],
            creativeAuthority: buildAuthority(),
            projectContext: ambiguousDeviceTypeContext,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'addDevice', reason: 'Provider value deviceType does not match the user request' },
        ]);
    });

    it('refuses a call on a track the admitted authority does not name', () => {
        const result = bridge({
            calls: [addRadioFilter],
            creativeAuthority: buildAuthority({
                targets: [
                    {
                        provenance: 'contextual-selection',
                        objectType: 'track',
                        objectIds: ['bass'],
                        parentTrackId: null,
                    },
                ],
                creationSlots: [{ objectType: 'device', parentObjectId: 'bass', budget: 4 }],
            }),
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections[0]?.reason).toMatch(/^Creative authority /u);
    });

    it('grounds every plan-created track inside the budget the authority published', () => {
        const result = bridgeBandProposal({ creationSlots: [TRACK_CREATION_SLOT], itemCount: 4 });

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual(['addTrack', 'addTrack', 'addTrack', 'addTrack']);
    });

    /**
     * The batch declares batch-local bindings, so one refusal takes the whole proposal down rather
     * than committing the four tracks that fit and dropping the fifth on the musician's behalf.
     */
    it('refuses the plan-created track past the published budget and the batch that carried it', () => {
        const result = bridgeBandProposal({ creationSlots: [TRACK_CREATION_SLOT], itemCount: 5 });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { index: 4, name: 'addTrack', reason: 'Creative authority has spent its track creation budget of 4' },
        ]);
    });

    it('refuses every plan-created track when the authority published no track creation slot', () => {
        const result = bridgeBandProposal({
            creationSlots: [{ objectType: 'device', parentObjectId: 'guitar', budget: 4 }],
            itemCount: 3,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { index: 0, name: 'addTrack', reason: ARRANGEMENT_REFUSAL_REASON },
            { index: 1, name: 'addTrack', reason: ARRANGEMENT_REFUSAL_REASON },
            { index: 2, name: 'addTrack', reason: ARRANGEMENT_REFUSAL_REASON },
        ]);
    });

    it('leaves a creative call standing when a cue in the same prompt withdraws a different planned action', () => {
        const result = bridge({
            calls: [addRadioFilter, { name: 'muteTrack', arguments: { trackId: 'bass' } }],
            creativeAuthority: buildAuthority(),
            prompt: 'make it sound like a radio, mute the bass, actually never mind the mute',
        });

        expect(result.actions).toMatchObject([
            { type: 'addDevice', payload: { trackId: 'guitar', deviceType: 'radio-filter' } },
        ]);
        expect(result.rejections).toMatchObject([
            { name: 'muteTrack', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it('grounds setDeviceParameter on brightness when a negated word contains an intent verb as a substring', () => {
        expectBrightnessGrounded('make the Guitar brighter, do not touch the preset', 0.8);
    });

    it('refuses setDeviceParameter when the prompt explicitly negates that intent', () => {
        const result = bridge({
            calls: [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'guitar-filter-1', paramId: 'brightness', value: 0.8 },
                },
            ],
            creativeAuthority: buildAuthority(),
            projectContext: brightnessContext,
            prompt: 'do not set the brightness',
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'setDeviceParameter', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it('grounds a device and its setting on a track the same batch creates under the nested slot', () => {
        const result = bridgeSynthProposal({
            creationSlots: [TRACK_CREATION_SLOT, NESTED_DEVICE_SLOT],
            items: [
                synthTrackItem,
                {
                    id: 'add-radio',
                    name: 'addDevice',
                    arguments: { trackId: '$synth', deviceType: 'radio-filter', binding: 'radio' },
                    dependsOn: ['make-synth'],
                },
                {
                    id: 'set-radio-gain',
                    name: 'setDeviceParameter',
                    arguments: {
                        deviceId: '$radio',
                        paramId: SYNTH_DEVICE_PARAM_ID,
                        value: SYNTH_DEVICE_PARAM_VALUE,
                    },
                    dependsOn: ['add-radio'],
                },
            ],
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual(['addTrack', 'addDevice', 'setDeviceParameter']);
    });

    it('keeps a requested beat on a new MIDI track alongside the bounded Guitar treatment', () => {
        const prompt = 'create a beat on a new MIDI track and make Guitar sound like a radio';
        const creativeAuthority = buildAuthority({
            mode: 'create',
            editDimensions: ['processing', 'arrangement', 'midi-content'],
            creationSlots: [
                TRACK_CREATION_SLOT,
                NESTED_CLIP_SLOT,
                { objectType: 'device', parentObjectId: 'guitar', budget: 1 },
            ],
        });
        const compiled = compileArbitraryCommandList({
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan: synthPlan,
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'make-beat-track',
                                    name: 'addTrack',
                                    arguments: { name: 'Beat Track', kind: 'midi', binding: 'beat-track' },
                                },
                                {
                                    id: 'make-beat-clip',
                                    name: 'addClip',
                                    arguments: {
                                        trackId: '$beat-track',
                                        startBeat: 0,
                                        endBeat: 4,
                                        name: 'Beat',
                                        binding: 'beat-clip',
                                    },
                                    dependsOn: ['make-beat-track'],
                                },
                                {
                                    id: 'write-beat',
                                    name: 'addNotes',
                                    arguments: {
                                        clipId: '$beat-clip',
                                        notes: [{ pitch: 36, startBeat: 0, duration: 1, velocity: 100 }],
                                    },
                                    dependsOn: ['make-beat-clip'],
                                },
                                {
                                    id: 'treat-guitar',
                                    name: 'addDevice',
                                    arguments: { deviceType: 'radio-filter' },
                                    selector: {
                                        targetArgument: 'trackId',
                                        entity: 'track',
                                        where: { name: 'Guitar' },
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
            context: createdDeviceContext,
            creativeAuthority,
            revision: PROJECT_REVISION,
        });
        if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
            throw new Error(compiled.status === 'rejected' ? compiled.reason : 'Expected compiler evidence');
        }
        const result = bridgeGroundedLlmToolCalls({
            calls: compiled.compilerEvidence.commands,
            compilerEvidence: compiled.compilerEvidence,
            context: createdDeviceContext,
            creativeAuthority,
            projectRevision: PROJECT_REVISION,
            prompt,
        });
        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual(['addTrack', 'addClip', 'addNotes', 'addDevice']);
        expect(result.actionCommandGraph?.dependenciesByActionIndex[2]).toContain(1);
        expect(result.actionCommandGraph?.dependenciesByActionIndex).toHaveLength(4);
    });

    it('refuses the device past the nested slot budget and the batch that carried it', () => {
        const result = bridgeSynthProposal({
            creationSlots: [TRACK_CREATION_SLOT, NESTED_DEVICE_SLOT],
            items: [synthTrackItem, ...radioFilterItems(5)],
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { index: 5, name: 'addDevice', reason: 'Creative authority has spent its device creation budget of 4' },
        ]);
    });

    it('refuses a device on a stamped track the project holds and the authority does not name', () => {
        const result = bridgeSynthProposal({
            creationSlots: [TRACK_CREATION_SLOT, NESTED_DEVICE_SLOT],
            items: [
                synthTrackItem,
                {
                    id: 'add-radio',
                    name: 'addDevice',
                    arguments: { deviceType: 'radio-filter', binding: 'radio' },
                    selector: {
                        targetArgument: 'trackId',
                        entity: 'track',
                        where: { name: STAMPED_TRACK_NAME },
                        quantity: { unit: 'targets', exactly: 1 },
                    },
                },
            ],
            projectContext: stampedTrackContext,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            {
                index: 1,
                name: 'addDevice',
                reason: `Creative authority does not cover the track ${STAMPED_TRACK_ID}`,
            },
        ]);
    });

    /**
     * The nested clip slot is what bounds these clips, so the refusal it issues stands rather than
     * being ridden past on the track slot the same batch already spent for the track holding them.
     */
    it('refuses the clip past the nested slot budget instead of riding the published track slot', () => {
        const result = bridgeSynthProposal({
            creationSlots: [TRACK_CREATION_SLOT, NESTED_CLIP_SLOT],
            items: [synthTrackItem, ...synthClipItems(NESTED_CLIP_SLOT.budget + 1)],
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            {
                index: NESTED_CLIP_SLOT.budget + 1,
                name: 'addClip',
                reason: getSpentCreationBudgetReason('clip', NESTED_CLIP_SLOT.budget),
            },
        ]);
    });

    it('refuses a device on the created track when the authority published no nested device slot', () => {
        const result = bridgeSynthProposal({
            creationSlots: [TRACK_CREATION_SLOT],
            items: [synthTrackItem, ...radioFilterItems(1)],
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            {
                index: 1,
                name: 'addDevice',
                reason: 'Creative authority publishes no device creation slot here',
            },
        ]);
    });
});

describe('device bypass prohibitions in open-ended requests (#8949)', () => {
    const eqDevice = {
        id: 'keys-eq',
        name: 'Keys EQ',
        type: 'builtin-eq',
        bypassed: false,
        parameters: [],
    };

    const mixingTracks: ProjectContextTrack[] = [
        { ...guitarTrack, id: 'vocals', name: 'Vocals', clips: [], clipCount: 0, devices: [], deviceCount: 0 },
        { ...guitarTrack, id: 'keys', name: 'Keys', clips: [], clipCount: 0, devices: [eqDevice], deviceCount: 1 },
        { ...guitarTrack, id: 'drums', name: 'Drums', clips: [], clipCount: 0, devices: [], deviceCount: 0 },
        { ...guitarTrack, id: 'bass', name: 'Bass', clips: [], clipCount: 0, devices: [], deviceCount: 0 },
    ];

    const mixingContext: ProjectContext = {
        ...context,
        selectedTrackId: 'keys',
        availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
        tracks: mixingTracks,
    };

    const mixingAuthority = buildAuthority({
        selection: { trackId: 'keys', clipId: null, clipIds: [], activeView: 'mix' },
        targets: mixingTracks.map((track) => ({
            provenance: 'agent-decided' as const,
            objectType: 'track' as const,
            objectIds: [track.id],
            parentTrackId: null,
        })),
        editDimensions: ['processing'],
        creationSlots: [],
    });

    const bypassKeysEqCall: ToolCallResult = {
        name: 'bypassDevice',
        arguments: { deviceId: 'keys-eq', bypassed: true },
    };

    const failingPhrasings = [
        'balance the levels without bypassing the Keys EQ',
        'balance the levels with no bypassing',
        'balance the levels, keep the Keys EQ on',
        'balance the levels, keep the Keys EQ active',
        'balance the levels, leave the Keys EQ alone',
        'balance the levels, leave the Keys EQ enabled',
        "balance the levels, don't turn off the Keys EQ",
        "balance the levels, don't turn anything off",
        'balance the levels, keep all the EQs on',
    ];

    const controlPhrasings = [
        "balance the levels, don't bypass the Keys EQ",
        "balance the levels, don't bypass anything",
        "balance the levels, don't bypass any EQ",
        'balance the levels, never bypass the Keys EQ',
        "balance the levels, don't disable the Keys EQ",
    ];

    it.each(failingPhrasings)('refuses bypassDevice for %j', (prompt) => {
        const result = bridge({
            calls: [bypassKeysEqCall],
            creativeAuthority: mixingAuthority,
            projectContext: mixingContext,
            prompt,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'bypassDevice', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it.each(controlPhrasings)('continues to refuse bypassDevice for control %j', (prompt) => {
        const result = bridge({
            calls: [bypassKeysEqCall],
            creativeAuthority: mixingAuthority,
            projectContext: mixingContext,
            prompt,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([
            { name: 'bypassDevice', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it.each(['balance the levels, keep the Keys EQ on', 'balance the levels, leave the Keys EQ alone'])(
        'still grounds non-bypass setTrackGain on Keys for %j',
        (prompt) => {
            const result = bridge({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'keys', gain: 0.7 } }],
                creativeAuthority: mixingAuthority,
                projectContext: mixingContext,
                prompt,
            });

            expect(result.rejections).toEqual([]);
            expect(result.actions).toMatchObject([{ type: 'setTrackGain', payload: { trackId: 'keys', gain: 0.7 } }]);
        }
    );

    it('admits bypassDevice when no bypass prohibition applies', () => {
        const result = bridge({
            calls: [bypassKeysEqCall],
            creativeAuthority: mixingAuthority,
            projectContext: mixingContext,
            prompt: 'balance the levels',
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'bypassDevice', payload: { deviceId: 'keys-eq', bypassed: true } },
        ]);
    });

    it('admits bypassDevice on Keys EQ when only Vocals EQ is protected', () => {
        const vocalsEqContext: ProjectContext = {
            ...mixingContext,
            tracks: mixingTracks.map((track) =>
                track.id === 'vocals'
                    ? {
                          ...track,
                          deviceCount: 1,
                          devices: [
                              {
                                  id: 'vocals-eq',
                                  name: 'Vocals EQ',
                                  type: 'builtin-eq',
                                  bypassed: false,
                                  parameters: [],
                              },
                          ],
                      }
                    : track
            ),
        };
        const result = bridge({
            calls: [bypassKeysEqCall],
            creativeAuthority: mixingAuthority,
            projectContext: vocalsEqContext,
            prompt: 'balance the levels, keep the Vocals EQ on',
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'bypassDevice', payload: { deviceId: 'keys-eq', bypassed: true } },
        ]);
    });

    it('admits unbypassing (bypassed: false) for active-state closer and refuses it for leave-alone closer', () => {
        const unbypassKeysEqCall: ToolCallResult = {
            name: 'bypassDevice',
            arguments: { deviceId: 'keys-eq', bypassed: false },
        };

        const allowed = bridge({
            calls: [unbypassKeysEqCall],
            creativeAuthority: mixingAuthority,
            projectContext: mixingContext,
            prompt: 'balance the levels, keep the Keys EQ on',
        });
        expect(allowed.rejections).toEqual([]);
        expect(allowed.actions).toMatchObject([
            { type: 'bypassDevice', payload: { deviceId: 'keys-eq', bypassed: false } },
        ]);

        const refused = bridge({
            calls: [unbypassKeysEqCall],
            creativeAuthority: mixingAuthority,
            projectContext: mixingContext,
            prompt: 'balance the levels, leave the Keys EQ alone',
        });
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toMatchObject([
            { name: 'bypassDevice', reason: 'Provider action is not grounded in the user request' },
        ]);
    });
});
