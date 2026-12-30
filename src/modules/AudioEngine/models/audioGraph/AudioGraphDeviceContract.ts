import { type Device } from '../TrackViewTypes';

import {
    type AudioGraphDeviceParameterTarget,
    type AudioGraphDeviceTarget,
    type AudioGraphHoldWrite,
    type AudioGraphStepWrite,
} from './AudioGraphTargets';

/**
 * One row of a bacteria device's modulation-assignment table, already mapped
 * onto the engine's own source/target grammar and amount scale
 * (`NumericBacteriaModAssignment`,
 * `src/modules/Bacteria/models/BacteriaModulationIds.ts`).
 *
 * Numeric rather than the UI's string ids because both carriers' engines take
 * this shape directly: the wasm boundary and the native wire both index a
 * fixed source/target table with small integers, and mapping happens once,
 * beside the grammar it depends on, rather than again on each backend.
 */
export type NativeModAssignmentRow = Readonly<{
    sourceId: number;
    targetParam: number;
    amount: number;
}>;

/**
 * A device as it travels a graph command, carrying the native sample bank key
 * and modulation-assignment table beside project truth.
 *
 * Neither is project truth and neither is ever read off a saved device: the
 * bank store keys `sampleBankKey`, and a bacteria device's `deviceState`
 * chunk (opaque to this backend) is what `modAssignments` is mapped from.
 * `projectDeviceForNativeBody` sets each for the one device type whose
 * native body needs it beyond `parameterValues`.
 *
 * Both live on the command device rather than the project view because the
 * Arrangement device is assigned to the project view at injected call sites
 * such as `buildDeviceChain`, and an optional property the Arrangement device
 * lacks makes the type-aware lint resolve those calls to the injectable's
 * `any` signature.
 */
/** Runtime projection only. Neither request nor native receipt belongs in a project. */
export type NativeGrinderModel = Readonly<{ requestId: string; modelJson: string }>;
export type NativeGrinderModelReceipt = Readonly<{
    trackId: string;
    deviceId: string;
    engineId: string;
    targetGeneration: string;
    requestId: string;
    contentHash: string;
}>;

export type AudioGraphDevice = Device & {
    grinderModel?: NativeGrinderModel;
    sampleBankKey?: string;
    modAssignments?: readonly NativeModAssignmentRow[];
};

/**
 * A device chain, in project order, as one splice.
 *
 * Ordering is the whole content of a chain command: the device *identities* and
 * their parameters are project truth, and where they sit relative to each other
 * is what the backend has to reproduce. Generators (instruments, zero-input
 * nodes) accumulate into the chain input rather than displacing it, which is
 * the fan-in the web `rebuildChain` permits and a strictly serial chain cannot
 * express.
 */
export type AudioGraphDeviceChain = readonly AudioGraphDevice[];

/**
 * Write a device's own parameter.
 *
 * Its own command, carrying its own narrower write type, so that the one
 * pairing a backend would have to silently discard — a ramp aimed at a
 * parameter whose values only step — cannot be constructed at all. Hold only
 * cancels the pending tail; it never supplies a replacement value.
 */
export type AudioGraphWriteDeviceParameterCommand = Readonly<{
    kind: 'write-device-parameter';
    target: AudioGraphDeviceParameterTarget;
    write: AudioGraphStepWrite | AudioGraphHoldWrite;
}>;

type HostedParameterTouchIdentity = Readonly<{
    instanceId: string;
    generation: number;
    gesture: number;
}>;

export type AudioGraphHostedParameterTouchCommand = HostedParameterTouchIdentity &
    Readonly<{
        kind: 'hosted-parameter-touch';
        target: AudioGraphDeviceParameterTarget;
    }> &
    (Readonly<{ operation: 'acquire' | 'write'; value: number }> | Readonly<{ operation: 'release' }>);

export type NativeHostedParameterTouchReceipt = HostedParameterTouchIdentity &
    Readonly<{
        operation: 'acquire' | 'write' | 'release';
    }> &
    (
        | Readonly<{ disposition: 'applied'; frame: number; loopWraps: number; beat: number; sampleRate: number }>
        | Readonly<{ disposition: 'refused'; reason: string; ownership: 'none' | 'matching' | 'different' }>
        | Readonly<{ disposition: 'unobserved'; reason: string }>
    );

/**
 * Land a whole record of a device's own parameters at the next audio callback,
 * replacing each parameter's current value and leaving whatever the device's
 * stamp queue is holding untouched.
 *
 * The immediate counterpart of {@link AudioGraphWriteDeviceParameterCommand},
 * and a record rather than one write, because what reaches here is a patch: a
 * Fermenter's is around a hundred keys, and a morph or a macro drag reloads the
 * whole record at animation-frame rate. A stamped write cannot carry that — a
 * backend's per-device queue holds a few dozen pending stamps in total, so one
 * patch overruns it several times over — while a value applied on the next
 * callback queues nothing.
 *
 * It addresses a **native built-in** only. An externally hosted plugin's
 * parameters are the plugin's own, addressed over the plugin host's control
 * path, and a backend refuses one aimed there rather than mapping it through a
 * built-in vocabulary that cannot name it.
 *
 * Keys are the built-in's own native parameter names — for a Fermenter, the
 * instrument's snake_case vocabulary, not the camelCase descriptor ids a panel
 * authors. A key the device has no address for refuses the whole batch, naming
 * the device and the key, exactly as {@link
 * AudioGraphWriteDeviceParameterCommand} does: a batch reported applied while
 * some of its values went nowhere is worse than one refused.
 */
export type AudioGraphSetGrinderModelCommand = Readonly<{
    kind: 'set-grinder-model';
    target: AudioGraphDeviceTarget;
    requestId: string;
    modelJson: string | null;
    values: Readonly<Record<string, number>>;
    resetParameterIds?: readonly string[];
}>;

export type AudioGraphSetDeviceParametersCommand = Readonly<{
    kind: 'set-device-parameters';
    target: AudioGraphDeviceTarget;
    values: Readonly<Record<string, number>>;
}>;

/**
 * The most parameters one {@link AudioGraphSetDeviceParametersCommand} may
 * carry, mirroring the native mapper's `MAX_IMMEDIATE_DEVICE_PARAMETERS`
 * (`crates/sourdaw-native/src/commands/graph.rs`).
 *
 * The engine charges a record's key count against that ceiling before it parses
 * a single name, and refuses the whole batch over a record that crosses it, so
 * a producer that sends a patch as one record has to know where the line is.
 * The figure is sized from this side rather than from a claimed instrument
 * vocabulary: a Fermenter's patch is one key per field plus one per macro slot,
 * and 128 holds a full one with headroom. This mirror is what pins that fit —
 * the Rust doc says so, and the spec beside it renders every factory preset
 * through the same projection the wire uses and reads the key count.
 */
export const MAX_IMMEDIATE_DEVICE_PARAMETERS = 128;

/**
 * Set a device's bypass on the engine's own chain, at the next audio callback.
 *
 * The live counterpart of the `bypassed` field a device's topology carries: the
 * engine learns a mid-roll toggle when the toggle happens, rather than at the
 * next strip rebuild that re-sends the whole topology. Addresses the chain slot
 * the device is spliced into — the same address
 * {@link AudioGraphSetDeviceParametersCommand} writes values through — so the
 * carrier skips the device's pass and runs its dry line in place of it.
 *
 * It addresses a **native built-in** only. An externally hosted plugin's bypass
 * is owned by the plugin host's own control path, which the plugin's device node
 * writes directly; a second live writer would race that ordered path.
 */
export type AudioGraphSetDeviceBypassCommand = Readonly<{
    kind: 'set-device-bypass';
    target: AudioGraphDeviceTarget;
    bypassed: boolean;
}>;

/**
 * Replace a bacteria device's whole modulation-assignment table on the
 * backend's own instance, at the next audio callback.
 *
 * The live counterpart of {@link AudioGraphDevice.modAssignments}: a live
 * edit — add, remove, or reorder a row — reaches an already-built strip
 * through this, exactly as {@link AudioGraphSetDeviceParametersCommand} is
 * the live counterpart of `parameterValues`. The table has no per-entry
 * removal on either carrier, so this always replaces the whole thing —
 * `assignments: []` clears it and adds nothing back, which is how a user's
 * last row removal reaches the engine.
 *
 * A bacteria device only; a backend refuses this aimed at any other type.
 */
export type AudioGraphSetDeviceModAssignmentsCommand = Readonly<{
    kind: 'set-device-mod-assignments';
    target: AudioGraphDeviceTarget;
    assignments: readonly NativeModAssignmentRow[];
}>;
