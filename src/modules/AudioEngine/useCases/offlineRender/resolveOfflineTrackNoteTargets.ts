import { type Track } from '#/modules/Arrangement/stores';
import { type automationStore } from '#/modules/Automation/stores';
import { type buildOfflineModulatorPlans } from '#/modules/Automation/useCases';
import { type TempoMapStoreState } from '#/modules/Transport/stores';
import { getToasterSwingOffsetBeats } from '#/utils/toasterSwingProjection';

import { type BuiltinSynthVoice } from '../../models/BuiltinSynthVoice';
import { type SynthParams } from '../../models/SynthModels';
import { type OfflineDeviceAutomationLaw } from '../../repositories/offlineScheduler/automationScheduling';
import {
    type OfflineAutomationValueEvaluator,
    type OfflineChannelBendProjector,
    type OfflineChordPitchProjector,
    type OfflineMidiArticulationResolver,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflineBeatAtSecondsFromAnchor } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { resolveDrumKit } from '../../services/deviceResolution';
import { type DeviceNodeEntry } from '../buildDeviceChain';
import { hasPadOutputHost } from '../deviceCapabilities/hasPadOutputHost';
import { hostsPadOutputs } from '../deviceCapabilities/hostsPadOutputs';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { resolveDrumKitVoice } from '../resolveDrumKitVoice';
import { builtinSynthVoice } from '../scheduling/builtinSynthVoice';

import { createOfflineSynthAutomation } from './createOfflineSynthAutomation';
import { selectOfflineNoteReceiver } from './selectOfflineNoteReceiver';

type OfflineAutomationLane = NonNullable<(typeof automationStore)['value']>['lanes'][number];

type OfflineTargetKitDef = NonNullable<ReturnType<BuiltinSynthVoice['getDrumKitDefByIndex']>>;
type OfflineTargetDrumKit = NonNullable<ReturnType<typeof resolveDrumKit>>;

export type OfflineTrackNoteTargetRoute =
    | { kind: 'silent' }
    | {
          kind: 'instrument';
          instrumentControls: NonNullable<DeviceNodeEntry['instrumentControls']>;
      }
    | { kind: 'kitDef'; kitDef: OfflineTargetKitDef }
    | { kind: 'drumKit'; drumKit: OfflineTargetDrumKit }
    | { kind: 'builtin'; synthParams: SynthParams };

type OfflineTrackNoteTargetFamily = Exclude<OfflineTrackNoteTargetRoute, { kind: 'silent' }>;

type ResolveOfflineTrackNoteTargetsInput = {
    track: Track;
    allTracks?: ReadonlyArray<Track>;
    deviceEntries: readonly DeviceNodeEntry[];
    lanes: readonly OfflineAutomationLane[];
    modulators: ReturnType<typeof buildOfflineModulatorPlans>;
    includeAutomation: boolean;
    deviceParameterLaw: OfflineDeviceAutomationLaw;
    evaluateAutomationValue: OfflineAutomationValueEvaluator | null;
    beatAtSecondsFromAnchor: OfflineBeatAtSecondsFromAnchor | null | undefined;
    projectChordPitch: OfflineChordPitchProjector;
    resolveArticulationId?: OfflineMidiArticulationResolver | null;
    projectChannelBend?: OfflineChannelBendProjector | null;
    changes: TempoMapStoreState['changes'];
    defaultTempo: number;
    regionStartSeconds: number;
    compensationDelaySeconds: number;
    sampleRate: number;
};

export type OfflineTrackNoteTargets = {
    isToaster: boolean;
    toasterDeviceId: string | null;
    isToasterChild: boolean;
    voice: BuiltinSynthVoice;
    drumKitGain: number;
    route: OfflineTrackNoteTargetRoute;
    hasYeastTransform: boolean;
    followSynthNote: ReturnType<typeof createOfflineSynthAutomation>;
    projectPitch: (input: {
        pitch: number;
        referenceBeat: number;
        targetBeat: number;
        followChordTrack?: boolean;
    }) => number;
    getScheduledArticulationId: (articulation: string | undefined) => number | undefined;
    dispatchControl: DeviceNodeEntry['strategy']['controlChange'];
    dispatchExpression: DeviceNodeEntry['strategy']['noteExpression'];
    channelBendProjector: OfflineChannelBendProjector | null;
    toasterSwingOffsetBeats: (startBeat: number, toasterPadIndex: number) => number;
};

type OfflineTargetPitchFacts = {
    track: Track;
    isToaster: boolean;
    kitDef: OfflineTargetKitDef | null;
    drumKit: OfflineTargetDrumKit | null;
    projectChordPitch: OfflineChordPitchProjector;
};

type OfflineTargetSwingFacts = {
    track: Track;
    lanes: readonly OfflineAutomationLane[];
    evaluateAutomationValue: OfflineAutomationValueEvaluator | null;
    toasterDeviceId: string | null;
};

function resolveOfflineTargetToaster(instrumentEntry: DeviceNodeEntry | undefined): {
    isToaster: boolean;
    toasterDeviceId: string | null;
} {
    if (instrumentEntry && hostsPadOutputs(instrumentEntry.deviceType)) {
        return { isToaster: true, toasterDeviceId: instrumentEntry.deviceId };
    }
    return { isToaster: false, toasterDeviceId: null };
}

function resolveOfflineTargetFamily(
    instrumentControls: NonNullable<DeviceNodeEntry['instrumentControls']> | null,
    kitDef: OfflineTargetKitDef | null,
    drumKit: OfflineTargetDrumKit | null,
    sampler: { voice: BuiltinSynthVoice; devices: Track['devices'] }
): OfflineTrackNoteTargetFamily {
    if (instrumentControls) {
        return { kind: 'instrument', instrumentControls };
    }
    if (kitDef) {
        return { kind: 'kitDef', kitDef };
    }
    if (drumKit) {
        return { kind: 'drumKit', drumKit };
    }
    return { kind: 'builtin', synthParams: sampler.voice.getSynthParamsFromDevices(sampler.devices) };
}

function createOfflineTargetPitchProjector({
    track,
    isToaster,
    kitDef,
    drumKit,
    projectChordPitch,
}: OfflineTargetPitchFacts) {
    function projectPitch({
        pitch,
        referenceBeat,
        targetBeat,
        followChordTrack,
    }: {
        pitch: number;
        referenceBeat: number;
        targetBeat: number;
        followChordTrack?: boolean;
    }): number {
        if (!(followChordTrack ?? track.followChordTrack) || drumKit || kitDef || isToaster) {
            return pitch;
        }
        return projectChordPitch({ pitch, referenceBeat, targetBeat });
    }
    return projectPitch;
}

function createOfflineTargetArticulationResolver(
    instrumentEntry: DeviceNodeEntry | undefined,
    resolveArticulationId: OfflineMidiArticulationResolver | null | undefined
) {
    function getScheduledArticulationId(articulation: string | undefined): number | undefined {
        if (!instrumentEntry) {
            return undefined;
        }
        return resolveArticulationId?.({ deviceType: instrumentEntry.deviceType, articulation }) ?? undefined;
    }
    return getScheduledArticulationId;
}

function createOfflineTargetToasterSwing({
    track,
    lanes,
    evaluateAutomationValue,
    toasterDeviceId,
}: OfflineTargetSwingFacts) {
    function toasterSwingOffsetBeats(noteStartBeat: number, toasterPadIndex: number): number {
        if (toasterPadIndex < 0 || !evaluateAutomationValue || !toasterDeviceId) {
            return 0;
        }
        return getToasterSwingOffsetBeats({
            parentTrackId: track.id,
            toasterDeviceId,
            automationMode: track.automationMode,
            devices: track.devices,
            lanes,
            noteStartBeat,
            evaluateAutomationValue,
        });
    }
    return toasterSwingOffsetBeats;
}

function isOfflineTrackToasterChild(
    track: Track,
    allTracks: ReadonlyArray<Track> | undefined,
    instrumentControls: NonNullable<DeviceNodeEntry['instrumentControls']> | null
): boolean {
    if (instrumentControls || !track.parentId || !allTracks) {
        return false;
    }
    const parentTrack = allTracks.find((candidate) => candidate.id === track.parentId);
    return Boolean(parentTrack && hasPadOutputHost(parentTrack.devices));
}

function resolveOfflineTargetDispatch(
    track: Track,
    instrumentEntry: DeviceNodeEntry | undefined,
    projectChannelBend: OfflineChannelBendProjector | null | undefined
) {
    const dispatchControl = instrumentEntry?.strategy.controlChange;
    const dispatchExpression = instrumentEntry?.strategy.noteExpression;
    const hasYeast = track.devices.some((device) => isMidiTransformDevice(device.type));
    let channelBendProjector: OfflineChannelBendProjector | null = null;
    if (!hasYeast && dispatchExpression && projectChannelBend) {
        channelBendProjector = projectChannelBend;
    }
    return { dispatchControl, dispatchExpression, channelBendProjector };
}

function resolveOfflineTargetRoute(
    receiverSilent: boolean,
    family: OfflineTrackNoteTargetFamily
): OfflineTrackNoteTargetRoute {
    if (receiverSilent) {
        return { kind: 'silent' };
    }
    return family;
}

function createOfflineTargetSynthAutomation(
    input: ResolveOfflineTrackNoteTargetsInput,
    family: OfflineTrackNoteTargetFamily
) {
    let synthParams: SynthParams | null = null;
    if (family.kind === 'builtin') {
        synthParams = family.synthParams;
    }
    return createOfflineSynthAutomation({
        track: input.track,
        lanes: input.lanes,
        modulators: input.modulators,
        params: synthParams,
        includeAutomation: input.includeAutomation,
        deviceParameterLaw: input.deviceParameterLaw,
        evaluateAutomationValue: input.evaluateAutomationValue,
        beatAtSecondsFromAnchor: input.beatAtSecondsFromAnchor,
        changes: input.changes,
        defaultTempo: input.defaultTempo,
        regionStartSeconds: input.regionStartSeconds,
        compensationDelaySeconds: input.compensationDelaySeconds,
        sampleRate: input.sampleRate,
    });
}

/**
 * One offline note-target decision: the instrument the render's chain hands
 * notes to, the kit voice it resolves through the shared drum-kit owner, or
 * the fallback built-in synth. The route is the one fact the scheduler and
 * worklet publisher emit through; neither re-selects a family.
 */
export function resolveOfflineTrackNoteTargets(input: ResolveOfflineTrackNoteTargetsInput): OfflineTrackNoteTargets {
    const { track } = input;
    const {
        receiver,
        instrumentEntry,
        silent: receiverSilent,
    } = selectOfflineNoteReceiver(track.devices, input.deviceEntries);
    const instrumentControls = instrumentEntry?.instrumentControls ?? null;
    const toaster = resolveOfflineTargetToaster(instrumentEntry);

    // Live playback's resolution, step for step (`scheduleMidiNotes`): a kit
    // voices the track only when a drum device is its receiving instrument, the
    // dedicated drum-voice definition wins for every drum device type, and the
    // factory kit voices only a device no definition covers.
    const receivesOnDrumKit = receiver?.kind === 'drum';
    const voice = builtinSynthVoice.read('scheduleTrackClips');
    const drumKitVoice = resolveDrumKitVoice({
        devices: track.devices,
        receivesOnDrumKit,
        getDrumKitDefByIndex: voice.getDrumKitDefByIndex,
        resolveFactoryKit: resolveDrumKit,
    });
    const family = resolveOfflineTargetFamily(instrumentControls, drumKitVoice.kitDef, drumKitVoice.drumKit, {
        voice,
        devices: track.devices,
    });

    const followSynthNote = createOfflineTargetSynthAutomation(input, family);
    const projectPitch = createOfflineTargetPitchProjector({
        track,
        isToaster: toaster.isToaster,
        kitDef: drumKitVoice.kitDef,
        drumKit: drumKitVoice.drumKit,
        projectChordPitch: input.projectChordPitch,
    });
    const isToasterChild = isOfflineTrackToasterChild(track, input.allTracks, instrumentControls);
    const { dispatchControl, dispatchExpression, channelBendProjector } = resolveOfflineTargetDispatch(
        track,
        instrumentEntry,
        input.projectChannelBend
    );
    const getScheduledArticulationId = createOfflineTargetArticulationResolver(
        instrumentEntry,
        input.resolveArticulationId
    );
    const toasterSwingOffsetBeats = createOfflineTargetToasterSwing({
        track,
        lanes: input.lanes,
        evaluateAutomationValue: input.evaluateAutomationValue,
        toasterDeviceId: toaster.toasterDeviceId,
    });

    const route = resolveOfflineTargetRoute(receiverSilent, family);

    return {
        isToaster: toaster.isToaster,
        toasterDeviceId: toaster.toasterDeviceId,
        isToasterChild,
        voice,
        drumKitGain: drumKitVoice.gain,
        route,
        hasYeastTransform: track.devices.some((device) => isMidiTransformDevice(device.type)),
        followSynthNote,
        projectPitch,
        getScheduledArticulationId,
        dispatchControl,
        dispatchExpression,
        channelBendProjector,
        toasterSwingOffsetBeats,
    };
}
