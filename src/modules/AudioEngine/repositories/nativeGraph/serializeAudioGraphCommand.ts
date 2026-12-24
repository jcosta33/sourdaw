/**
 * The wire half of the native `AudioGraphBackend`: contract commands onto the
 * JSON payload `crates/sourdaw-native/src/commands/graph.rs` deserializes.
 *
 * This file is the hand-maintained TS side of that crate's wire mirror
 * (`GraphBatchPayload` and friends). Command-level fields are mapped
 * explicitly, so a field the contract grows does not cross this wire until
 * someone decides it does, here, against the Rust mirror — with one deliberate
 * exception: the leaf shapes whose contract type *is* the wire type
 * (`command.state`, `command.target`, `command.write`, and a device's
 * `parameterValues`) are spread. Those are primitive-valued records today, so
 * a spread copies exactly what the Rust mirror deserializes; the hazard it
 * leaves open is that a field grown onto one of those leaf types crosses
 * silently until `graph.rs` (which ignores unknown fields) is taught to read
 * it. The spellings are the contract's own — kebab-case `kind`/`shape` tags,
 * camelCase fields — because `graph.rs` was written to deserialize the
 * contract shape directly.
 *
 * Exactly two things change between the contract and the wire:
 *
 * - `source.buffer` is stripped. The `AudioBuffer` is the *web* realisation
 *   of the material and cannot cross an IPC boundary; only the identity does
 *   (`AudioGraphClipSource` states this law). The backend registers the
 *   buffer's PCM under `sourceId` through `register_timeline_sample` before
 *   the batch is applied — `collectBufferedClipSources` is the collection
 *   half of that.
 * - `Device.deviceState` is dropped. It is opaque project-owned state for the
 *   web offline hydrator; the native side ignores unknown fields, but an
 *   opaque value is not guaranteed to be structured-cloneable, so it never
 *   enters the payload at all.
 *
 * This module is pure and transport-free on purpose: the production backend
 * serializes through it over the desktop bridge, and the null test drives the
 * built addon in-process through the very same function — the serializer is
 * the unit the null test proves, and only the transport differs between the
 * two.
 */

import {
    type AudioGraphClipFade,
    type AudioGraphClipPassScope,
    type AudioGraphClipPlayback,
    type AudioGraphClipWindow,
    type AudioGraphClearClipsCommand,
    type AudioGraphCommand,
    type AudioGraphCorrelation,
    type AudioGraphDevice,
    type AudioGraphDeviceParameterTarget,
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiChannelMessage,
    type AudioGraphMidiNoteEvent,
    type AudioGraphParameterWrite,
    type AudioGraphLiveHold,
    type AudioGraphReleaseGrandBoulePreviewCommand,
    type AudioGraphReleaseLiveHoldsCommand,
    type AudioGraphRouteTarget,
    type AudioGraphScheduleClipCommand,
    type AudioGraphScheduleMidiCommand,
    type AudioGraphScheduledMidiEvent,
    type AudioGraphSendMidiControlCommand,
    type AudioGraphSendMidiNoteCommand,
    type AudioGraphSendTap,
    type AudioGraphClearMidiCommand,
    type AudioGraphSetDeviceBypassCommand,
    type AudioGraphSetDeviceModAssignmentsCommand,
    type AudioGraphSetDeviceParametersCommand,
    type AudioGraphSetGrinderModelCommand,
    type AudioGraphStartGrandBoulePreviewCommand,
    type AudioGraphStripParameterTarget,
    type AudioGraphStripState,
    type AudioGraphWriteDeviceParameterCommand,
    type AudioGraphWriteParameterCommand,
    type NativeModAssignmentRow,
} from '../../models/AudioGraphBackend';

import { serializeReleaseLiveHolds } from './serializeReleaseLiveHolds';
import {
    serializeSessionCommand,
    type AudioGraphSessionCommand,
    type NativeSessionWireCommand,
} from './serializeSessionCommand';

/** `DevicePayload` in `graph.rs`: project truth minus the opaque state. */
export type NativeGraphWireDevice = Readonly<{
    id: string;
    name: string;
    type: string;
    bypassed: boolean;
    parameterValues: Readonly<Record<string, number>>;
    externalPluginId?: string;
    externalInstanceId?: string;
    sampleBankKey?: string;
    modAssignments?: readonly NativeModAssignmentRow[];
    grinderModel?: Readonly<{ requestId: string; modelJson: string }>;
}>;

/** `ClipSourcePayload` in `graph.rs`: the identity, never the realisation. */
export type NativeGraphWireClipSource = Readonly<{
    sourceId: string;
    /** The exact material version attached by batch serialization for a timeline lease. */
    materialVersion?: string;
}>;

/** `ClipPlaybackPayload` in `graph.rs`. */
export type NativeGraphWireClipPlayback = Readonly<{
    trackId: string;
    source: NativeGraphWireClipSource;
    startTime: number;
    sourceOffsetSeconds: number;
    durationSeconds: number;
    playbackRate: number;
    gain: number;
    fade: AudioGraphClipFade;
    /** Absent means every pass, the mirror's default. */
    passScope?: AudioGraphClipPassScope;
    /** Absent means the whole playback, the mirror's default. */
    window?: AudioGraphClipWindow;
}>;

/** `MidiNotePayload` in `graph.rs`. */
export type NativeGraphWireMidiNote = Readonly<{
    time: number;
    note: number;
    velocity: number;
    channel: number;
    isNoteOn: boolean;
    probability?: number;
    clipIdHash?: number;
    eventIdHash?: number;
    absoluteOccurrenceIndex?: number;
    articulationId?: number;
}>;

/** `MidiChannelEventPayload` in `graph.rs`; the contract's own shape is already wire-safe. */
export type NativeGraphWireMidiChannelEvent = AudioGraphMidiChannelEvent;

/** Live CLAP input address used by the native-only graph contract. */
type NativeClapDetectorTarget = Readonly<{
    deviceId: string;
    instanceId: string;
    enginePluginId: number;
    engineIncarnation: string;
    portId: number;
}>;

/**
 * `GraphCommandPayload` in `graph.rs`. Everything the contract already states
 * in wire-safe terms is carried by its contract type. Device and clip
 * sources have their own wire types, and CLAP detector commands belong
 * to the native wire contract alone.
 */
export type NativeGraphWireCommand =
    | Readonly<{
          kind: 'create-track-strip';
          trackId: string;
          name: string;
          state: AudioGraphStripState;
          devices: readonly NativeGraphWireDevice[];
          honorMuted: boolean;
          contributesAudio: boolean;
      }>
    | Readonly<{
          kind: 'create-bus-strip';
          busId: string;
          name: string;
          state: AudioGraphStripState;
          devices: readonly NativeGraphWireDevice[];
          honorMuted: boolean;
          contributesAudio: boolean;
      }>
    | Extract<AudioGraphCommand, { kind: 'connect-clap-aux-return' | 'disconnect-clap-aux-return' }>
    | Readonly<{ kind: 'set-track-output'; trackId: string; target: AudioGraphRouteTarget }>
    | Readonly<{
          kind: 'connect-clap-detector';
          sourceStripId: string;
          sourceChannel: 'left' | 'right';
          target: NativeClapDetectorTarget;
      }>
    | Readonly<{ kind: 'disconnect-clap-detector'; target: NativeClapDetectorTarget }>
    | Readonly<{ kind: 'set-track-input-monitoring'; trackId: string; enabled: boolean }>
    | Readonly<{ kind: 'release-track-input-carrier'; trackId: string }>
    | Readonly<{ kind: 'add-send'; trackId: string; busId: string; tap: AudioGraphSendTap; level: number }>
    | Readonly<{ kind: 'remove-send'; trackId: string; busId: string }>
    | Readonly<{ kind: 'insert-device'; trackId: string; device: NativeGraphWireDevice; index: number }>
    | Readonly<{ kind: 'remove-device'; trackId: string; deviceId: string }>
    | Readonly<{ kind: 'clear-clips'; trackId: string }>
    | Readonly<{ kind: 'write-parameter'; target: AudioGraphStripParameterTarget; write: AudioGraphParameterWrite }>
    | Readonly<{
          kind: 'write-device-parameter';
          target: AudioGraphDeviceParameterTarget;
          write: AudioGraphWriteDeviceParameterCommand['write'];
      }>
    | Readonly<{ kind: 'set-strip-vca-multiplier'; trackId: string; multiplier: number }>
    | Readonly<{
          kind: 'create-vca-track';
          vcaId: string;
          name?: string;
          gain?: number;
          muted?: boolean;
          soloed?: boolean;
      }>
    | Readonly<{ kind: 'remove-vca-track'; vcaId: string }>
    | Readonly<{ kind: 'set-vca-multiplier'; vcaId: string; multiplier: number }>
    | Readonly<{ kind: 'set-vca-mute'; vcaId: string; muted: boolean }>
    | Readonly<{ kind: 'set-vca-solo'; vcaId: string; soloed: boolean }>
    | Readonly<{ kind: 'set-strip-vca-assignment'; trackId: string; vcaId: string | null }>
    | Readonly<{ kind: 'set-strip-solo'; trackId: string; soloed: boolean }>
    | Readonly<{ kind: 'set-strip-solo-safe'; trackId: string; soloSafe: boolean }>
    | Readonly<{
          kind: 'set-device-parameters';
          trackId: string;
          deviceId: string;
          values: Readonly<Record<string, number>>;
      }>
    | Readonly<{
          kind: 'set-grinder-model';
          trackId: string;
          deviceId: string;
          requestId: string;
          modelJson: string | null;
          values: Readonly<Record<string, number>>;
          resetParameterIds?: readonly string[];
      }>
    | Readonly<{ kind: 'set-device-bypass'; trackId: string; deviceId: string; bypassed: boolean }>
    | Readonly<{
          kind: 'set-device-mod-assignments';
          trackId: string;
          deviceId: string;
          assignments: readonly NativeModAssignmentRow[];
      }>
    | Readonly<{ kind: 'schedule-clip'; playback: NativeGraphWireClipPlayback }>
    // The contract's device target is flattened here, because `graph.rs` reads
    // the strip and the device as the variant's own fields rather than as a
    // nested target: only `write-device-parameter` needs a target object, and
    // only because it also names a parameter.
    | Readonly<{
          kind: 'schedule-midi';
          trackId: string;
          deviceId: string;
          probabilitySeed: number;
          notes: readonly (NativeGraphWireMidiNote | NativeGraphWireMidiChannelEvent)[];
      }>
    | Readonly<{
          kind: 'send-midi-note';
          trackId: string;
          deviceId: string;
          note: number;
          velocity: number;
          channel: number;
          isNoteOn: boolean;
      }>
    | Readonly<{
          kind: 'send-midi-channel' | 'chase-midi-channel';
          trackId: string;
          deviceId: string;
          channel: number;
          message: AudioGraphMidiChannelMessage;
      }>
    | Readonly<{ kind: 'release-live-holds'; channel?: number; holds?: readonly AudioGraphLiveHold[] }>
    | Readonly<{
          kind: 'start-grand-boule-preview';
          trackId: string;
          deviceId: string;
          generation: string;
          strikeId: number;
          note: number;
          velocity: number;
      }>
    | Readonly<{
          kind: 'release-grand-boule-preview';
          trackId: string;
          deviceId: string;
          generation: string;
          strikeId: number;
      }>
    | Readonly<{
          kind: 'send-midi-control';
          trackId: string;
          deviceId: string;
          controller: number;
          value: number;
          channel: number;
      }>
    | Readonly<{ kind: 'clear-midi'; trackId: string; deviceId: string; fromTime: number; toTime: number | null }>
    | NativeSessionWireCommand;

/** `GraphBatchPayload` in `graph.rs`. */
export type NativeGraphWireBatch = Readonly<{
    schemaVersion: 1 | 2;
    correlation?: AudioGraphCorrelation;
    replaceTopology?: boolean;
    commands: readonly NativeGraphWireCommand[];
}>;

function serializeDevice(device: AudioGraphDevice): NativeGraphWireDevice {
    const wire: { -readonly [Key in keyof NativeGraphWireDevice]: NativeGraphWireDevice[Key] } = {
        id: device.id,
        name: device.name,
        type: device.type,
        bypassed: device.bypassed,
        parameterValues: { ...device.parameterValues },
    };
    if (device.externalPluginId !== undefined) {
        wire.externalPluginId = device.externalPluginId;
    }
    if (device.externalInstanceId !== undefined) {
        wire.externalInstanceId = device.externalInstanceId;
    }
    if (device.sampleBankKey !== undefined) {
        wire.sampleBankKey = device.sampleBankKey;
    }
    if (device.modAssignments !== undefined) {
        wire.modAssignments = [...device.modAssignments];
    }
    if (device.grinderModel !== undefined) {
        wire.grinderModel = { requestId: device.grinderModel.requestId, modelJson: device.grinderModel.modelJson };
    }
    return wire;
}

function serializeFade(fade: AudioGraphClipFade): AudioGraphClipFade {
    return {
        ...(fade.fadeIn
            ? { fadeIn: fade.fadeIn.reachesFullAt !== undefined ? { reachesFullAt: fade.fadeIn.reachesFullAt } : {} }
            : {}),
        ...(fade.fadeOut
            ? { fadeOut: fade.fadeOut.beginsAt !== undefined ? { beginsAt: fade.fadeOut.beginsAt } : {} }
            : {}),
        microFadeSeconds: fade.microFadeSeconds,
    };
}

function serializePlayback(playback: AudioGraphClipPlayback): NativeGraphWireClipPlayback {
    if (playback.envelope !== undefined) {
        // The native wire has no envelope vocabulary, and a dropped curve is a
        // clip that prints without the fade the musician drew — the exact
        // defect #2865 fixed on the Web Audio path. The native producers gate
        // envelope-carrying clips back onto that carrier, so one reaching here
        // is a producer defect, and refusing it is how it surfaces instead of
        // laundering into a silently flat file.
        throw new Error('a schedule-clip carrying a gain envelope cannot cross the native wire');
    }
    const wire: { -readonly [Key in keyof NativeGraphWireClipPlayback]: NativeGraphWireClipPlayback[Key] } = {
        trackId: playback.trackId,
        // The one deliberate omission in this file: the buffer stays behind.
        source: { sourceId: playback.source.sourceId },
        startTime: playback.startTime,
        sourceOffsetSeconds: playback.sourceOffsetSeconds,
        durationSeconds: playback.durationSeconds,
        playbackRate: playback.playbackRate,
        gain: playback.gain,
        fade: serializeFade(playback.fade),
    };
    // Absent is every pass and the whole playback on the Rust side, so
    // only a stated scope or window travels.
    if (playback.passScope !== undefined) {
        wire.passScope = playback.passScope;
    }
    if (playback.window !== undefined) {
        wire.window = serializeWindow(playback.window);
    }
    return wire;
}

function serializeWindow(window: AudioGraphClipWindow): AudioGraphClipWindow {
    const { fromFrame, toFrame, atFrame, sampleRate, closingFadeFrames } = window;
    if (closingFadeFrames === undefined) {
        return { fromFrame, toFrame, atFrame, sampleRate };
    }
    return { fromFrame, toFrame, atFrame, sampleRate, closingFadeFrames };
}

/** A channel message carries a `message` and a note does not: the shape `graph.rs` tells them apart by. */
function serializeScheduledMidiEvent(
    event: AudioGraphScheduledMidiEvent
): NativeGraphWireMidiNote | NativeGraphWireMidiChannelEvent {
    if ('message' in event) {
        return { time: event.time, channel: event.channel, message: event.message };
    }
    return serializeMidiNote(event);
}

function serializeMidiNote(note: AudioGraphMidiNoteEvent): NativeGraphWireMidiNote {
    return {
        time: note.time,
        note: note.note,
        velocity: note.velocity,
        channel: note.channel,
        isNoteOn: note.isNoteOn,
        // Absence is the mirror's default on each of these, and the default is
        // the meaning the contract gives an absent field, so only a stated one
        // travels.
        ...(note.probability !== undefined ? { probability: note.probability } : {}),
        ...(note.clipIdHash !== undefined ? { clipIdHash: note.clipIdHash } : {}),
        ...(note.eventIdHash !== undefined ? { eventIdHash: note.eventIdHash } : {}),
        ...(note.absoluteOccurrenceIndex !== undefined
            ? { absoluteOccurrenceIndex: note.absoluteOccurrenceIndex }
            : {}),
        ...(note.articulationId !== undefined ? { articulationId: note.articulationId } : {}),
    };
}

/**
 * The timeline-addressed MIDI commands, which share one law with the live
 * pair below: the contract's device target is flattened, because `graph.rs`
 * reads the strip and the device as each variant's own fields.
 */
function serializeMidiCommand(
    command: AudioGraphScheduleMidiCommand | AudioGraphClearMidiCommand
): NativeGraphWireCommand {
    switch (command.kind) {
        case 'schedule-midi':
            return {
                kind: 'schedule-midi',
                trackId: command.target.trackId,
                deviceId: command.target.deviceId,
                // A project value, stated once here and stamped onto every note
                // by the mirror; the roll mixes it first, so it has no default.
                probabilitySeed: command.probabilitySeed,
                notes: command.notes.map(serializeScheduledMidiEvent),
            };
        case 'clear-midi':
            return {
                kind: 'clear-midi',
                trackId: command.target.trackId,
                deviceId: command.target.deviceId,
                fromTime: command.fromTime,
                // `null` is the open end and travels as itself: the mirror reads
                // an absent field the same way, but a producer that means "to
                // the end of the store" should be able to say so.
                toTime: command.toTime,
            };
    }
    // Unreachable while the switch covers the narrowed union.
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}

type AudioGraphTimelineMaterialCommand =
    | AudioGraphScheduleClipCommand
    | AudioGraphClearClipsCommand
    | AudioGraphScheduleMidiCommand
    | AudioGraphClearMidiCommand;

const TIMELINE_MATERIAL_COMMAND_KINDS: ReadonlySet<AudioGraphCommand['kind']> = new Set<
    AudioGraphTimelineMaterialCommand['kind']
>(['schedule-clip', 'clear-clips', 'schedule-midi', 'clear-midi']);

function isTimelineMaterialCommand(command: AudioGraphCommand): command is AudioGraphTimelineMaterialCommand {
    return TIMELINE_MATERIAL_COMMAND_KINDS.has(command.kind);
}

/** The clip and MIDI material a strip plays from the timeline, and the clears that retract it. */
function serializeTimelineMaterial(command: AudioGraphTimelineMaterialCommand): NativeGraphWireCommand {
    switch (command.kind) {
        case 'schedule-clip':
            return { kind: 'schedule-clip', playback: serializePlayback(command.playback) };
        case 'clear-clips':
            return { kind: 'clear-clips', trackId: command.trackId };
        case 'schedule-midi':
        case 'clear-midi':
            return serializeMidiCommand(command);
    }
    // Unreachable while the switch covers the narrowed union.
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}

type AudioGraphLiveInputCommand =
    | Extract<AudioGraphCommand, { kind: 'set-track-input-monitoring' | 'release-track-input-carrier' }>
    | AudioGraphSendMidiNoteCommand
    | Extract<AudioGraphCommand, { kind: 'send-midi-channel' | 'chase-midi-channel' }>
    | AudioGraphReleaseLiveHoldsCommand
    | AudioGraphSendMidiControlCommand
    | AudioGraphStartGrandBoulePreviewCommand
    | AudioGraphReleaseGrandBoulePreviewCommand;

const LIVE_INPUT_COMMAND_KINDS: ReadonlySet<AudioGraphCommand['kind']> = new Set<AudioGraphLiveInputCommand['kind']>([
    'set-track-input-monitoring',
    'release-track-input-carrier',
    'send-midi-note',
    'send-midi-channel',
    'chase-midi-channel',
    'release-live-holds',
    'send-midi-control',
    'start-grand-boule-preview',
    'release-grand-boule-preview',
]);

function isLiveInputCommand(command: AudioGraphCommand): command is AudioGraphLiveInputCommand {
    return LIVE_INPUT_COMMAND_KINDS.has(command.kind);
}

/** Live input addresses a strip or device and carries no timeline position. */
function serializeLiveInput(command: AudioGraphLiveInputCommand): NativeGraphWireCommand {
    if (command.kind === 'set-track-input-monitoring') {
        return { kind: command.kind, trackId: command.trackId, enabled: command.enabled };
    }
    if (command.kind === 'release-track-input-carrier') {
        return { kind: command.kind, trackId: command.trackId };
    }
    if (command.kind === 'release-live-holds') {
        return serializeReleaseLiveHolds(command);
    }
    const target = { trackId: command.target.trackId, deviceId: command.target.deviceId };
    switch (command.kind) {
        case 'send-midi-note':
            return {
                kind: command.kind,
                ...target,
                note: command.note,
                velocity: command.velocity,
                channel: command.channel,
                isNoteOn: command.isNoteOn,
            };
        case 'send-midi-channel':
        case 'chase-midi-channel':
            return { kind: command.kind, ...target, channel: command.channel, message: command.message };
        case 'send-midi-control':
            return {
                kind: command.kind,
                ...target,
                controller: command.controller,
                value: command.value,
                channel: command.channel,
            };
        case 'start-grand-boule-preview':
            return {
                kind: command.kind,
                ...target,
                generation: command.generation,
                strikeId: command.strikeId,
                note: command.note,
                velocity: command.velocity,
            };
        case 'release-grand-boule-preview':
            return {
                kind: command.kind,
                ...target,
                generation: command.generation,
                strikeId: command.strikeId,
            };
    }
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}

/**
 * Every command that writes onto an already-inserted device, addressed either
 * by the contract's own `target` object (the two `write-*` commands, whose
 * mirror wants that target nested) or by a `target.{trackId,deviceId}` pair
 * flattened onto the variant's own fields (the three `set-device-*`
 * commands) — split out of the main switch purely to keep that switch's own
 * branch count reasoned-about; the five share no single shape, only a family.
 */
function serializeDeviceWrite(
    command:
        | AudioGraphWriteParameterCommand
        | AudioGraphWriteDeviceParameterCommand
        | AudioGraphSetDeviceParametersCommand
        | AudioGraphSetGrinderModelCommand
        | AudioGraphSetDeviceBypassCommand
        | AudioGraphSetDeviceModAssignmentsCommand
): NativeGraphWireCommand {
    switch (command.kind) {
        case 'write-parameter':
            return { kind: 'write-parameter', target: { ...command.target }, write: { ...command.write } };
        case 'write-device-parameter':
            return { kind: 'write-device-parameter', target: { ...command.target }, write: { ...command.write } };
        case 'set-grinder-model':
            return serializeGrinderModel(command);
        case 'set-device-parameters':
            return {
                kind: 'set-device-parameters',
                trackId: command.target.trackId,
                deviceId: command.target.deviceId,
                values: { ...command.values },
            };
        case 'set-device-bypass':
            return {
                kind: 'set-device-bypass',
                trackId: command.target.trackId,
                deviceId: command.target.deviceId,
                bypassed: command.bypassed,
            };
        case 'set-device-mod-assignments':
            return {
                kind: 'set-device-mod-assignments',
                trackId: command.target.trackId,
                deviceId: command.target.deviceId,
                assignments: [...command.assignments],
            };
    }
    // Unreachable while the switch covers the narrowed union.
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}

type AudioGraphDeviceWriteCommand =
    | AudioGraphWriteParameterCommand
    | AudioGraphWriteDeviceParameterCommand
    | AudioGraphSetDeviceParametersCommand
    | AudioGraphSetGrinderModelCommand
    | AudioGraphSetDeviceBypassCommand
    | AudioGraphSetDeviceModAssignmentsCommand;

const DEVICE_WRITE_COMMAND_KINDS: ReadonlySet<AudioGraphDeviceWriteCommand['kind']> = new Set([
    'write-parameter',
    'write-device-parameter',
    'set-device-parameters',
    'set-grinder-model',
    'set-device-bypass',
    'set-device-mod-assignments',
]);

/** Narrows to the {@link serializeDeviceWrite} family by one membership test, not five case labels. */
function isDeviceWriteCommand(command: AudioGraphCommand): command is AudioGraphDeviceWriteCommand {
    return DEVICE_WRITE_COMMAND_KINDS.has(command.kind as AudioGraphDeviceWriteCommand['kind']);
}

function serializeGrinderModel(command: AudioGraphSetGrinderModelCommand): NativeGraphWireCommand {
    const base = {
        kind: command.kind,
        trackId: command.target.trackId,
        deviceId: command.target.deviceId,
        requestId: command.requestId,
        modelJson: command.modelJson,
        values: { ...command.values },
    };
    if (!command.resetParameterIds) {
        return base;
    }
    return { ...base, resetParameterIds: [...command.resetParameterIds] };
}

const ROUTE_COMMAND_KINDS = [
    'connect-clap-aux-return',
    'disconnect-clap-aux-return',
    'set-track-output',
    'add-send',
    'remove-send',
] as const;

type AudioGraphRoutingCommand = Extract<AudioGraphCommand, { kind: (typeof ROUTE_COMMAND_KINDS)[number] }>;
const ROUTE_COMMANDS: ReadonlySet<AudioGraphCommand['kind']> = new Set(ROUTE_COMMAND_KINDS);

function isRoutingCommand(command: AudioGraphCommand): command is AudioGraphRoutingCommand {
    return ROUTE_COMMANDS.has(command.kind);
}

function serializeRoutingCommand(command: AudioGraphRoutingCommand): NativeGraphWireCommand {
    switch (command.kind) {
        case 'connect-clap-aux-return': {
            const { deviceId, instanceId, layoutWitness, portId } = command.source;
            return {
                kind: 'connect-clap-aux-return',
                sourceTrackId: command.sourceTrackId,
                busId: command.busId,
                source: { deviceId, instanceId, layoutWitness, portId },
            };
        }
        case 'disconnect-clap-aux-return':
            // Native distinguishes a partial scope from a legacy disconnect.
            return command;
        case 'set-track-output':
            return { kind: 'set-track-output', trackId: command.trackId, target: { ...command.target } };
        case 'add-send':
            return {
                kind: 'add-send',
                trackId: command.trackId,
                busId: command.busId,
                tap: command.tap,
                level: command.level,
            };
        case 'remove-send':
            return { kind: 'remove-send', trackId: command.trackId, busId: command.busId };
    }
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}

const SESSION_COMMANDS: ReadonlySet<AudioGraphCommand['kind']> = new Set<AudioGraphSessionCommand['kind']>([
    'set-transport',
    'set-transport-maps',
    'set-monitor-shadow',
    'set-master-gain',
]);

function isSessionCommand(command: AudioGraphCommand): command is AudioGraphSessionCommand {
    return SESSION_COMMANDS.has(command.kind);
}

const VCA_COMMAND_KINDS = [
    'create-vca-track',
    'remove-vca-track',
    'set-vca-multiplier',
    'set-vca-mute',
    'set-vca-solo',
    'set-strip-vca-assignment',
    'set-strip-solo',
    'set-strip-solo-safe',
] as const;

type AudioGraphVcaCommand = Extract<AudioGraphCommand, { kind: (typeof VCA_COMMAND_KINDS)[number] }>;
const VCA_COMMANDS: ReadonlySet<AudioGraphCommand['kind']> = new Set(VCA_COMMAND_KINDS);

function isVcaCommand(command: AudioGraphCommand): command is AudioGraphVcaCommand {
    return VCA_COMMANDS.has(command.kind);
}

function serializeVcaCommand(command: AudioGraphVcaCommand): NativeGraphWireCommand {
    switch (command.kind) {
        case 'create-vca-track':
            return {
                kind: 'create-vca-track',
                vcaId: command.vcaId,
                ...(command.name !== undefined ? { name: command.name } : {}),
                ...(command.gain !== undefined ? { gain: command.gain } : {}),
                ...(command.muted !== undefined ? { muted: command.muted } : {}),
                ...(command.soloed !== undefined ? { soloed: command.soloed } : {}),
            };
        case 'remove-vca-track':
            return { kind: 'remove-vca-track', vcaId: command.vcaId };
        case 'set-vca-multiplier':
            return { kind: 'set-vca-multiplier', vcaId: command.vcaId, multiplier: command.multiplier };
        case 'set-vca-mute':
            return { kind: 'set-vca-mute', vcaId: command.vcaId, muted: command.muted };
        case 'set-vca-solo':
            return { kind: 'set-vca-solo', vcaId: command.vcaId, soloed: command.soloed };
        case 'set-strip-vca-assignment':
            return { kind: 'set-strip-vca-assignment', trackId: command.trackId, vcaId: command.vcaId };
        case 'set-strip-solo':
            return { kind: 'set-strip-solo', trackId: command.trackId, soloed: command.soloed };
        case 'set-strip-solo-safe':
            return { kind: 'set-strip-solo-safe', trackId: command.trackId, soloSafe: command.soloSafe };
    }
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}

export function serializeAudioGraphCommand(command: AudioGraphCommand): NativeGraphWireCommand {
    if (isSessionCommand(command)) {
        return serializeSessionCommand(command);
    }
    if (isVcaCommand(command)) {
        return serializeVcaCommand(command);
    }
    if (isDeviceWriteCommand(command)) {
        return serializeDeviceWrite(command);
    }
    if (isLiveInputCommand(command)) {
        return serializeLiveInput(command);
    }
    if (isTimelineMaterialCommand(command)) {
        return serializeTimelineMaterial(command);
    }
    if (isRoutingCommand(command)) {
        return serializeRoutingCommand(command);
    }
    switch (command.kind) {
        case 'create-track-strip':
            return {
                kind: 'create-track-strip',
                trackId: command.trackId,
                name: command.name,
                state: { ...command.state },
                devices: command.devices.map(serializeDevice),
                honorMuted: command.honorMuted,
                contributesAudio: command.contributesAudio,
            };
        case 'create-bus-strip':
            return {
                kind: 'create-bus-strip',
                busId: command.busId,
                name: command.name,
                state: { ...command.state },
                devices: command.devices.map(serializeDevice),
                honorMuted: command.honorMuted,
                contributesAudio: command.contributesAudio,
            };
        case 'insert-device':
            return {
                kind: 'insert-device',
                trackId: command.trackId,
                device: serializeDevice(command.device),
                index: command.index,
            };
        case 'remove-device':
            return { kind: 'remove-device', trackId: command.trackId, deviceId: command.deviceId };
        case 'set-strip-vca-multiplier':
            return { kind: 'set-strip-vca-multiplier', trackId: command.trackId, multiplier: command.multiplier };
    }
    // Unreachable while the switch covers the union. Typed `never` so a command
    // added to the contract fails the typecheck here rather than crossing the
    // wire in a shape the Rust mirror never agreed to.
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}
