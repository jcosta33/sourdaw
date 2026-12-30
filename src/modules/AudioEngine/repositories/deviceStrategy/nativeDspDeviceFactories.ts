import { type NativeDspDeviceType } from '#/utils/nativeDspDeviceTypes';
import { resolvePianoPedalMove } from '#/utils/pianoPedalController';

import { isBacteriaDevice, createBacteriaNode } from '../../engine/BacteriaNode';
import { isCrumbsDevice, createCrumbsNode } from '../../engine/CrumbsNode';
import { isCrustDevice, createCrustNode } from '../../engine/CrustNode';
import { isFermenterDevice, createFermenterNode } from '../../engine/FermenterNode';
import { isGlutenDevice, createGlutenNode } from '../../engine/GlutenNode';
import { isGrandBouleDevice, createGrandBouleNode } from '../../engine/GrandBouleNode';
import { isGrinderDevice, createGrinderNode } from '../../engine/GrinderNode';
import { isKneadDevice, createKneadNode } from '../../engine/KneadNode';
import { isLevainDevice, createLevainNode } from '../../engine/LevainNode';
import { isProofChamberDevice, createProofChamberNode } from '../../engine/ProofChamberNode';
import { isProofDevice, createProofNode } from '../../engine/ProofNode';
import { isScoringDevice, createScoringNode } from '../../engine/ScoringNode';
import { isToasterDevice, createToasterNode } from '../../engine/ToasterNode';
import { createTransientShaperNode, isTransientShaperDevice } from '../../engine/TransientShaperNode';
import { type DeviceRuntimeOfflineFacts } from '../../models/BuiltinDeviceRuntime';
import { type LevainNoteOnOptions } from '../../models/NoteInputRequests';
import { type RuntimeDeviceControlTarget } from '../../models/RuntimeDeviceControl';
import { isOfflineAudioContext } from '../../transformers/isOfflineAudioContext';
import { registerOfflineWorkletPlan } from '../offlineScheduler/offlineWorkletPlans';

import {
    type DeviceControllerRequest,
    type DeviceNoteOffRequest,
    type DeviceNoteOnRequest,
    type OfflineAutomationSegment,
} from './AudioDeviceStrategy';

export type NativeDspNode = {
    workletNode: AudioWorkletNode;
    setParam?: (name: string, value: number) => void;
    acceptsScheduledParam?: (name: string) => boolean;
    scheduleParam?: (name: string, segments: readonly OfflineAutomationSegment[]) => void;
    /** An AudioParam this node's engine reads from its a-rate parameter array. */
    offlineAutomationParam?: (name: string) => AudioParam | null;
    setBypass?: (bypassed: boolean) => void;
    noteOn?: (request: DeviceNoteOnRequest) => void;
    noteOff?: (request: DeviceNoteOffRequest) => void;
    /** Set only by the factories whose engine honours stored controllers; see `AudioDeviceStrategy.controlChange`. */
    controlChange?: (request: DeviceControllerRequest) => void;
    connectPadOutput?: (pad: number, destination: AudioNode) => void;
    disconnectPadOutput?: (pad: number, destination: AudioNode) => void;
    setPadDryRouted?: (pad: number, routed: boolean) => void;
    destroy?: () => void;
    ready: Promise<Record<string, unknown>>;
    runtimeFailure?: Promise<never>;
    runtimeHealthCheck?: () => Promise<void>;
    /** Posts an offline neural patch through the node's own target and sequence before setup completes. */
    applyOfflineNeuralPatch?: (patch: Record<string, unknown>) => void;
    /** Consumes captured setup before the constructed strategy can admit rendering. */
    completeOfflineSetup?: () => Promise<void>;
    /** Set by every latent device: its engine's latency in frames after every parameter already posted. */
    requestLatencySamples?: () => Promise<number>;
};

/**
 * A node whose note surface has been mapped onto the named request contract.
 *
 * The two binders below produce this by spreading the node. That is a shallow
 * copy, and it is only correct because all four note-voicing factories return
 * plain object literals whose methods close over local state — no classes, no
 * getters, no `this`. A future node that is a class instance or exposes an
 * accessor would lose behaviour here while still satisfying this type. Wrap it
 * explicitly rather than spreading if that day comes.
 */
type NoteBoundNode<TNode> = Omit<TNode, 'noteOn' | 'noteOff'> & Required<Pick<NativeDspNode, 'noteOn' | 'noteOff'>>;

/**
 * The melodic instruments — Fermenter, Levain, Grand Boule, Crumbs — all publish
 * `noteOn` as `(note, velocity, sampleFrame?, channel?)`.
 *
 * Their `noteOff` signatures do not agree, so there is one binder per shape
 * rather than one for all four. Fermenter and Levain take
 * `(note, sampleFrame?, channel?)`; Grand Boule puts a release velocity in slot
 * 3 and its channel in slot 4; Crumbs has no channel surface. Binding them all
 * through a single `(note, sampleFrame?)` adapter compiled — the trailing
 * parameters are optional — and silently dropped the member channel, so an
 * offline release could not tell two notes at the same pitch apart.
 */
type MelodicNoteOn = (note: number, velocity: number, sampleFrame?: number, channel?: number) => void;

type ChannelReleaseNoteNode = {
    noteOn: MelodicNoteOn;
    noteOff: (note: number, sampleFrame?: number, channel?: number) => void;
};

type PlainReleaseNoteNode = {
    noteOn: MelodicNoteOn;
    noteOff: (note: number, sampleFrame?: number) => void;
};

type ReleaseVelocityNoteNode = {
    noteOn: MelodicNoteOn;
    noteOff: (note: number, sampleFrame?: number, releaseVelocity?: number, channel?: number) => void;
};

type ArticulatedMelodicNoteNode = {
    noteOn: (
        note: number,
        velocity: number,
        sampleFrame?: number,
        channelOrOptions?: number | LevainNoteOnOptions
    ) => void;
    noteOff: (note: number, sampleFrame?: number, channel?: number) => void;
};

/** Toaster is pad-addressed: `(pad, velocity, midiNote?, sampleFrame?)`. */
type PadNoteNode = {
    noteOn: (pad: number, velocity: number, midiNote?: number, sampleFrame?: number) => void;
    noteOff: (pad: number, sampleFrame?: number) => void;
};

function bindMelodicNotes<TNode extends PlainReleaseNoteNode>(node: TNode): NoteBoundNode<TNode> {
    return {
        ...node,
        noteOn: ({ noteOrPad, velocity, sampleFrame, channel }) =>
            node.noteOn(noteOrPad, velocity, sampleFrame, channel),
        noteOff: ({ noteOrPad, sampleFrame }) => node.noteOff(noteOrPad, sampleFrame),
    };
}

function bindChannelReleaseMelodicNotes<TNode extends ChannelReleaseNoteNode>(node: TNode): NoteBoundNode<TNode> {
    return {
        ...node,
        noteOn: ({ noteOrPad, velocity, sampleFrame, channel }) =>
            node.noteOn(noteOrPad, velocity, sampleFrame, channel),
        noteOff: ({ noteOrPad, sampleFrame, channel }) => node.noteOff(noteOrPad, sampleFrame, channel),
    };
}

function bindReleaseVelocityMelodicNotes<TNode extends ReleaseVelocityNoteNode>(node: TNode): NoteBoundNode<TNode> {
    return {
        ...node,
        noteOn: ({ noteOrPad, velocity, sampleFrame, channel }) =>
            node.noteOn(noteOrPad, velocity, sampleFrame, channel),
        // Slot 3 is the release velocity this path has no value for; the
        // channel belongs in slot 4.
        noteOff: ({ noteOrPad, sampleFrame, channel }) => node.noteOff(noteOrPad, sampleFrame, undefined, channel),
    };
}

function bindArticulatedMelodicNotes<TNode extends ArticulatedMelodicNoteNode>(node: TNode): NoteBoundNode<TNode> {
    return {
        ...node,
        noteOn: ({ noteOrPad, velocity, sampleFrame, channel, articulationId }) =>
            node.noteOn(noteOrPad, velocity, sampleFrame, { channel, articulationId }),
        noteOff: ({ noteOrPad, sampleFrame, channel }) => node.noteOff(noteOrPad, sampleFrame, channel),
    };
}

function bindPadNotes<TNode extends PadNoteNode>(node: TNode): NoteBoundNode<TNode> {
    return {
        ...node,
        noteOn: ({ noteOrPad, velocity, midiNote, sampleFrame }) =>
            node.noteOn(noteOrPad, velocity, midiNote, sampleFrame),
        noteOff: ({ noteOrPad, sampleFrame }) => node.noteOff(noteOrPad, sampleFrame),
    };
}

type RuntimeFailureChannel = {
    readonly promise: Promise<never>;
    report: (message: string) => void;
};

function createRuntimeFailureChannel(): RuntimeFailureChannel {
    let rejectRuntimeFailure: ((error: Error) => void) | undefined;
    const runtimeFailure = new Promise<never>((_resolve, reject) => {
        rejectRuntimeFailure = reject;
    });
    // The render kernel adopts this signal only after every strip is prepared.
    // Observe an earlier fault without consuming the rejection it will race.
    void runtimeFailure.catch(() => undefined);

    return {
        promise: runtimeFailure,
        report: (message) => {
            rejectRuntimeFailure?.(new Error(message));
            rejectRuntimeFailure = undefined;
        },
    };
}

function offlineEffectFactory(
    createNode: (
        ctx: BaseAudioContext,
        target: RuntimeDeviceControlTarget | undefined,
        onFailure: (message: string) => void
    ) => Promise<NativeDspNode>
) {
    return async (ctx: BaseAudioContext, controlTarget?: RuntimeDeviceControlTarget): Promise<NativeDspNode> => {
        const failure = createRuntimeFailureChannel();
        const node = await createNode(ctx, controlTarget, failure.report);
        return {
            ...node,
            runtimeFailure: failure.promise,
            // Rendering can finish before the last fault message arrives. A latency
            // reply crosses the same ordered port and rejects for a faulted engine.
            runtimeHealthCheck: async () => {
                if (!node.requestLatencySamples) {
                    throw new Error('Offline effect cannot confirm processor health');
                }
                await node.requestLatencySamples();
            },
        };
    };
}

async function createFermenterOfflineNode(ctx: BaseAudioContext): Promise<NativeDspNode> {
    const runtimeFailure = createRuntimeFailureChannel();
    const node = await createFermenterNode(ctx, undefined, runtimeFailure.report);
    try {
        await node.ready;
    } catch (error) {
        node.destroy();
        throw error;
    }
    let unregister: (() => void) | undefined;
    if (isOfflineAudioContext(ctx)) {
        if (!node.admitOfflineNotes) {
            node.destroy();
            throw new Error('Fermenter offline note admission is unavailable');
        }
        unregister = registerOfflineWorkletPlan(ctx, node.workletNode, node.admitOfflineNotes);
    }
    return {
        ...bindChannelReleaseMelodicNotes(node),
        runtimeFailure: runtimeFailure.promise,
        destroy() {
            unregister?.();
            node.destroy();
        },
    };
}

async function createCrustOfflineNode(ctx: BaseAudioContext): Promise<NativeDspNode> {
    const runtimeFailure = createRuntimeFailureChannel();
    const node = await createCrustNode(
        ctx,
        undefined,
        undefined,
        undefined,
        runtimeFailure.report,
        (worklet, admit) => {
            if (!isOfflineAudioContext(ctx)) {
                throw new Error('Crust offline plan unavailable');
            }
            return registerOfflineWorkletPlan(ctx, worklet, admit);
        }
    );
    return {
        ...node,
        runtimeFailure: runtimeFailure.promise,
        runtimeHealthCheck: async () => {
            if (!node.requestLatencySamples) {
                throw new Error('Offline Crust cannot confirm processor health');
            }
            await node.requestLatencySamples();
        },
    };
}

async function createToasterOfflineNode(ctx: BaseAudioContext): Promise<NativeDspNode> {
    const runtimeFailure = createRuntimeFailureChannel();
    const node = await createToasterNode(ctx, undefined, runtimeFailure.report);
    try {
        await node.ready;
    } catch (error) {
        node.destroy();
        throw error;
    }
    let unregister: (() => void) | undefined;
    if (node.admitOfflineNotes && isOfflineAudioContext(ctx)) {
        unregister = registerOfflineWorkletPlan(ctx, node.workletNode, node.admitOfflineNotes);
    }
    return {
        ...bindPadNotes(node),
        runtimeFailure: runtimeFailure.promise,
        destroy() {
            unregister?.();
            node.destroy();
        },
    };
}

async function createLevainOfflineNode(ctx: BaseAudioContext): Promise<NativeDspNode> {
    const runtimeFailure = createRuntimeFailureChannel();
    const node = await createLevainNode(ctx, undefined, runtimeFailure.report);
    return {
        ...bindArticulatedMelodicNotes(node),
        // The raw wire byte, as live input sends it: the engine reads a controller number and a 7-bit value.
        controlChange: ({ controller, value, sampleFrame }) => node.handleCc(controller, value, sampleFrame),
        runtimeFailure: runtimeFailure.promise,
    };
}

async function createCrumbsOfflineNode(ctx: BaseAudioContext): Promise<NativeDspNode> {
    const runtimeFailure = createRuntimeFailureChannel();
    const node = await createCrumbsNode(ctx, undefined, runtimeFailure.report);
    return { ...bindMelodicNotes(node), runtimeFailure: runtimeFailure.promise };
}

async function createGrandBouleOfflineNode(ctx: BaseAudioContext): Promise<NativeDspNode> {
    const runtimeFailure = createRuntimeFailureChannel();
    const node = await createGrandBouleNode(ctx, undefined, runtimeFailure.report);
    return {
        ...bindReleaseVelocityMelodicNotes(node),
        controlChange: ({ controller, value, sampleFrame }) => {
            const move = resolvePianoPedalMove(controller, value);
            if (move === null) {
                return;
            }
            if (move.pedal === 'sustain') {
                node.setSustain(move.position, sampleFrame);
            } else if (move.pedal === 'sostenuto') {
                node.setSostenuto(move.engaged, sampleFrame);
            } else {
                node.setUnaCorda(move.engaged, sampleFrame);
            }
        },
        runtimeFailure: runtimeFailure.promise,
        runtimeHealthCheck: node.runtimeHealthCheck,
    };
}

export type NativeDspDeviceFactory = {
    /**
     * The canonical type this factory builds.
     *
     * Declared alongside `matches` rather than derived from it, because a
     * predicate cannot be asked what it accepts. It is what welds this list to
     * `NATIVE_DSP_DEVICE_TYPES` and therefore to the hydration table in the
     * composition root: a device added here without a canonical type does not
     * compile, and `nativeDspDeviceTypeWeld.spec.ts` asserts every declared type
     * is one its own `matches` actually claims, so the two cannot drift apart
     * silently.
     */
    readonly type: NativeDspDeviceType;
    readonly matches: (deviceType: string) => boolean;
    readonly create: (ctx: BaseAudioContext, controlTarget?: RuntimeDeviceControlTarget) => Promise<NativeDspNode>;
    readonly runtime: DeviceRuntimeOfflineFacts;
};

const NATIVE_DSP_OFFLINE_RUNTIME: DeviceRuntimeOfflineFacts = {
    source: 'AudioEngine.nativeDspDeviceFactories',
    availability: 'available',
};

/**
 * The one list of native DSP devices the offline path can build.
 *
 * The device registry's matcher and the strategy factory's dispatch used to be
 * two hand-maintained lists, and they drifted: `grand-boule` had a branch in the
 * factory but was missing from the matcher, so no factory claimed it,
 * `createDevice` threw, and `buildDeviceChain` skipped it — a frozen or bounced
 * GrandBoule track rendered silence. Live playback was unaffected (it goes
 * through `wasmDeviceRegistry`), which is why the gap survived. Both the matcher
 * and the factory now read this table, so a device cannot be buildable yet
 * unreachable (MD-4 review).
 *
 * The note-voicing entries wrap their node in the adapter for that device's own
 * note API. This is the only place a positional note call is still written, and
 * each one sits beside the device whose signature it encodes. The compiler will
 * not catch an entry bound to the wrong adapter — every adapter's parameter
 * types are mutually assignable, since each slot is `number | undefined` and
 * names carry no weight — so `nativeDspNoteBinding.spec.ts` asserts the slots
 * each of these five bindings actually produces, for release as well as attack.
 */
export const NATIVE_DSP_DEVICE_FACTORIES: readonly NativeDspDeviceFactory[] = [
    {
        type: 'fermenter',
        matches: isFermenterDevice,
        create: createFermenterOfflineNode,
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'toaster',
        matches: isToasterDevice,
        create: createToasterOfflineNode,
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'levain',
        matches: isLevainDevice,
        create: createLevainOfflineNode,
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    // Crumbs' catalog id carries the `builtin-` prefix, so `createDeviceRegistry`
    // has to let this table claim it ahead of the `builtin-` WebAudio arm — see
    // the exclusion there. Every other native id is unprefixed. Melodic, not pad:
    // Crumbs is addressed by pitch against the active sample's root note.
    {
        type: 'builtin-crumbs',
        matches: isCrumbsDevice,
        create: createCrumbsOfflineNode,
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'grand-boule',
        matches: isGrandBouleDevice,
        create: createGrandBouleOfflineNode,
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'gluten',
        matches: isGlutenDevice,
        create: offlineEffectFactory((ctx, _target, onFailure) =>
            createGlutenNode(ctx, undefined, undefined, undefined, onFailure)
        ),
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'crust',
        matches: isCrustDevice,
        create: createCrustOfflineNode,
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'bacteria',
        matches: isBacteriaDevice,
        create: offlineEffectFactory((ctx, target, onFailure) =>
            createBacteriaNode(ctx, undefined, undefined, target, onFailure)
        ),
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'grinder',
        matches: isGrinderDevice,
        create: (ctx, controlTarget) => createGrinderNode(ctx, undefined, undefined, controlTarget),
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'proof',
        matches: isProofDevice,
        create: offlineEffectFactory((ctx, _target, onFailure) =>
            createProofNode(ctx, undefined, undefined, undefined, onFailure)
        ),
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'dutch-oven',
        matches: isProofChamberDevice,
        create: (ctx) => createProofChamberNode(ctx),
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'native-scoring',
        matches: isScoringDevice,
        create: (ctx) => createScoringNode(ctx),
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'transient-shaper',
        matches: isTransientShaperDevice,
        create: async (context) => {
            const failure = createRuntimeFailureChannel();
            const node = await createTransientShaperNode(context, undefined, failure.report);
            return { ...node, runtimeFailure: failure.promise };
        },
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
    {
        type: 'knead',
        matches: isKneadDevice,
        create: (ctx) => createKneadNode(ctx),
        runtime: NATIVE_DSP_OFFLINE_RUNTIME,
    },
];

export function isNativeDspDevice(deviceType: string): boolean {
    return NATIVE_DSP_DEVICE_FACTORIES.some((factory) => factory.matches(deviceType));
}
