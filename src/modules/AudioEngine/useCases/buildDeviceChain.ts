import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import {
    compileFaustDSP,
    createFaustNode,
    isFaustInstrumentModule,
    isFaustModule,
} from '#/modules/PluginHost/useCases';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { type CapturedOfflineInstrument } from '../engine/audioDeviceRuntimeSink';
import { isPluginRequiresIsolationError } from '../engine/pluginHostingErrors';
import { createExportError } from '../errors/ExportError';
import { createFaustDeviceExportError } from '../errors/FaustDeviceExportError';
import { isOfflineDeviceLatencyMismatchError } from '../errors/OfflineDeviceLatencyMismatchError';
import { createOfflineGrinderSetupError, isOfflineGrinderSetupError } from '../errors/OfflineGrinderSetupError';
import { type Device } from '../models/TrackViewTypes';
import { type OfflineDeviceNode } from '../repositories/devices/types';
import {
    type DeviceNoteOffRequest,
    type DeviceNoteOnRequest,
} from '../repositories/deviceStrategy/AudioDeviceStrategy';
import { createWithheldDeviceStrategy } from '../repositories/deviceStrategy/createWithheldDeviceStrategy';
import { isDesktopExternalPluginRuntime } from '../repositories/deviceStrategy/isDesktopExternalPluginRuntime';
import { isHostedPluginInstanceLoaded } from '../repositories/deviceStrategy/isHostedPluginInstanceLoaded';
import { isNodelessOfflineDeviceType } from '../repositories/deviceStrategy/nodelessOfflineDeviceTypes';
import { createDeviceRegistry, type AudioDeviceStrategy } from '../repositories/deviceStrategy/setupDeviceStrategies';
import { isUnsupportedDeviceTypeError } from '../repositories/deviceStrategy/unsupportedDeviceTypeError';
import { createFaustDevice } from '../repositories/faustDeviceFactory';

import { engineParameterAdmissionRegistry } from './engineParameterAdmissionRegistry';
import { readLoadedExternalInstanceIds } from './livePlayback/readLoadedExternalInstanceIds';
import { assertCompensatedDeviceLatency } from './offlineRender/assertCompensatedDeviceLatency';
import { compensatedDeviceDropRefusal } from './offlineRender/compensatedDeviceDropRefusal';
import { isOfflineInstrumentDevice } from './offlineRender/isOfflineInstrumentDevice';
import { resolveCapturedOfflineSetup } from './offlineRender/resolveCapturedOfflineSetup';
import { resolveWorkletPort } from './offlineRender/resolveWorkletPort';
import { runOfflineInstrumentSetup } from './offlineRender/runOfflineInstrumentSetup';
import { unrenderableDeviceRefusal } from './offlineRender/unrenderableDeviceRefusal';

export type DeviceNodeEntry = {
    deviceId: string;
    deviceType: string;
    node: OfflineDeviceNode;
    strategy: AudioDeviceStrategy;
    /**
     * True when release admission refused this device and the entry is the
     * silent stand-in `createWithheldDeviceStrategy` built for it.
     *
     * Read rather than re-derived from `track.devices`, because it states what
     * this render actually put in the graph. A caller that asked admission
     * again would be a second source of truth that agrees today and drifts the
     * day the two questions are asked at different points.
     */
    releaseWithheld?: true;
    /**
     * Whether this device's output can reach the rendered file, copied from the
     * `contributesAudio` this chain build was handed.
     *
     * Required so a future constructor cannot leave it off and have an
     * automation refusal read `undefined` as "this strip prints": the offline
     * scheduler refuses an unrenderable lane only for a strip that prints
     * (#4424), and a silent omission would fail a render over an inaudible one.
     */
    contributesAudio: boolean;

    // Kept for backwards compatibility with consumers until fully migrated
    nativeDsp?: {
        setParam: (name: string, value: number) => void;
        setBypass: (bypassed: boolean) => void;
    };
    instrumentControls?: {
        noteOn: (request: DeviceNoteOnRequest) => void;
        noteOff: (request: DeviceNoteOffRequest) => void;
    };
};

export type BuildDeviceChainOutput = DeviceNodeEntry[];

const deviceRegistry = createDeviceRegistry({
    faustModuleMatcher: isFaustModule,
    faustInstrumentMatcher: isFaustInstrumentModule,
    createFaustDevice: ({ ctx, faustModuleId }) =>
        createFaustDevice({
            ctx,
            faustModuleId,
            compileFaustDSP,
            createFaustNode,
        }),
});

function exportCancelled(): Error {
    return createExportError('Export cancelled');
}

export type BuildDeviceChainContext = {
    /** Musician exports must not succeed with an audible, admitted Faust device missing. */
    refuseFailedFaustDevices?: boolean;
    instruments?: ReadonlyMap<string, CapturedOfflineInstrument>;
    loadedExternalInstanceIds?: ReadonlySet<string>;
    /** Track name, used only to make a failure message locatable by the user. */
    trackName?: string;
    /** The export's user-visible warning channel, for degraded devices. */
    onWarning?: (message: string) => void;
    /**
     * Whether anything this chain produces can reach the rendered file.
     *
     * A mixdown builds a strip for every non-disabled track so the routing
     * graph matches live, but only schedules the tracks that are audible or
     * feed a pre-fader cue send. A strip that is built and never scheduled
     * contributes silence by construction, so an unrenderable device on it
     * cannot make the file differ from the session — there is nothing to
     * refuse over. Pass `false` for those and the failure degrades to a
     * warning. Defaults to `true`: a caller that says nothing is assumed to be
     * rendering the track.
     */
    contributesAudio?: boolean;
    /**
     * The owning render's cancellation signal (#4440), threaded from
     * `renderOffline`/`exportStems` through the strip build. Present only for
     * renders that own user cancellation; its effect is that an instrument
     * setup interrupted by Cancel unwinds the build with `Export cancelled`
     * instead of degrading the device and reporting success. Callers that pass
     * nothing keep the degrade-to-silent contract unchanged.
     */
    cancellationSignal?: AbortSignal;
    /**
     * The render's resolved compensation figures, which its strips are delayed
     * by. A latent device whose own instance reports another latency refuses
     * the render instead of printing tracks out of line.
     */
    deviceLatencyMs?: ReadonlyMap<string, number>;
};

/**
 * Release the strategies this chain already built, before a refusal throws
 * past them.
 *
 * Every metered native device takes one of the shared 64 telemetry slots at
 * construction, and only its `destroy()` gives the slot back — the same reason
 * `destroyOfflineDeviceStrategies` exists for the success and failure paths of
 * a whole render. A refusal thrown out of the middle of a rack is the one exit
 * that helper cannot cover: the entries never reach the caller, so nothing
 * else can tear them down and the slots leak for the page session.
 *
 * A device that throws on the way out must not replace the refusal the user
 * needs to read, so each teardown is guarded and the loop carries on.
 */
function releaseBuiltStrategies(
    entries: readonly DeviceNodeEntry[],
    logger: { warn: (message: string) => void }
): void {
    for (const entry of entries) {
        try {
            entry.strategy.destroy?.();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            logger.warn(
                `Device ${entry.deviceType} (${entry.deviceId}) threw while a refused render tore it down: ${reason}`
            );
        }
    }
}

/** Release a strategy that never reached the caller, without masking the original failure. */
function releasePendingStrategy(
    pending: { strategy: AudioDeviceStrategy; deviceType: string } | undefined,
    logger: { warn: (message: string) => void }
): void {
    if (!pending) {
        return;
    }
    try {
        pending.strategy.destroy?.();
    } catch (teardownError) {
        logger.warn(`${pending.deviceType} threw during refused setup teardown: ${String(teardownError)}`);
    }
}

type ChainLogger = typeof logger;

type ChainAssemblyState = {
    entries: DeviceNodeEntry[];
    pending?: { strategy: AudioDeviceStrategy; deviceType: string };
};

async function assembleChain({
    ctx,
    activeDevices,
    inputNode,
    outputNode,
    context,
    trackLabel,
    contributesAudio,
    loadedInstanceIds,
    onDesktopRuntime,
    state,
    logger,
}: {
    ctx: BaseAudioContext;
    activeDevices: Device[];
    inputNode: AudioNode;
    outputNode: AudioNode;
    context: BuildDeviceChainContext;
    trackLabel: string;
    contributesAudio: boolean;
    loadedInstanceIds: ReadonlySet<string>;
    onDesktopRuntime: boolean;
    state: ChainAssemblyState;
    logger: ChainLogger;
}): Promise<BuildDeviceChainOutput> {
    let prev: AudioNode = inputNode;
    const sum = offlineDeterministicSum(ctx);
    for (const device of activeDevices) {
        let strategy: AudioDeviceStrategy | undefined;
        let releaseWithheld = false;
        const refuseFaustFailure =
            context.refuseFailedFaustDevices === true && contributesAudio && isFaustModule(device.type);
        // Asked before construction, and deliberately not folded into
        // the catch below. `findReleasedNativeDspDeviceFactory` returns
        // nothing for a withheld type, so the registry would throw a
        // plain `Error` here and the degrade branch could not tell
        // "withheld by policy" from "failed to load" — which is exactly
        // how a withheld instrument came back as the fallback synth.
        if (!isDeviceReleaseAdmitted(device.type)) {
            strategy = createWithheldDeviceStrategy(ctx, {
                acceptsNotes: isOfflineInstrumentDevice(device.type),
            });
            state.pending = { strategy, deviceType: device.type };
            releaseWithheld = true;
            // Named as withholding rather than as a load failure: the
            // user can act on the first (the device is gone from this
            // build) and cannot act on the second.
            context.onWarning?.(
                `Device "${device.type}" on track "${trackLabel}" is withheld from this build. Its project ` +
                    `data is preserved, but it renders silent and the export does not contain it.`
            );
        } else {
            try {
                strategy = await createAndHydrateOfflineDevice({
                    ctx,
                    device,
                    context,
                    trackLabel,
                    refuseFaustFailure,
                    logger,
                });
                state.pending = { strategy, deviceType: device.type };
                assertCompensatedDeviceLatency({
                    device,
                    strategy,
                    sampleRate: ctx.sampleRate,
                    deviceLatencyMs: context.deviceLatencyMs,
                    trackLabel,
                });
            } catch (error) {
                // Cancellation unwinds the build (#4440): the catch below
                // degrades and continues, which is exactly wrong for a
                // render the user stopped — it would hand back a chain
                // missing a device and let the export report success.
                // The signal, not the error's shape, decides: only a
                // render that threaded one can take this exit.
                if (context.cancellationSignal?.aborted) {
                    throw exportCancelled();
                }
                if (
                    isOfflineDeviceLatencyMismatchError(error) ||
                    (device.type === DEVICE_TYPE_IDS.grinder && contributesAudio && isOfflineGrinderSetupError(error))
                ) {
                    throw error;
                }
                if (refuseFaustFailure) {
                    const detail = error instanceof Error ? error.message : String(error);
                    throw createFaustDeviceExportError(
                        `Track "${trackLabel}" could not render device "${device.name}" (${device.type}): ${detail}. ` +
                            'No audio was exported. Restore the device or bypass it to export without it.',
                        error
                    );
                }
                const droppedRefusal = compensatedDeviceDropRefusal({
                    device,
                    deviceLatencyMs: context.deviceLatencyMs,
                    sampleRate: ctx.sampleRate,
                    contributesAudio,
                    trackLabel,
                    cause: error,
                });
                if (droppedRefusal) {
                    throw droppedRefusal;
                }
                // Refuse only for a device the session is actually
                // sounding — dropping one of those hands back a file the
                // session does not play. A type the catalog does not know
                // (a stale factory-preset display name), and a hosted
                // plugin with nothing loaded, are both silent in live
                // playback already, so dropping them offline reproduces
                // playback exactly and degrades instead;
                // `unrenderableDeviceRefusal` draws that line.
                //
                // A track whose audio cannot reach the file at all is never
                // worth refusing over; see `contributesAudio`.
                const loaded = isHostedPluginInstanceLoaded(device, {
                    loadedInstanceIds,
                    onDesktopRuntime,
                });
                const refusal = unrenderableDeviceRefusal(device, trackLabel, loaded);
                if (isUnsupportedDeviceTypeError(error) && contributesAudio && refusal !== undefined) {
                    throw createExportError(refusal, error);
                }
                // When the plugin fails because it requires cross-origin
                // isolation (SharedArrayBuffer), surface a user-visible message —
                // otherwise the device chain silently skipping the node is
                // invisible. Other failures stay at `warn` to avoid noise for
                // routine issues (missing assets, stale worklets during HMR, etc.).
                let detail = String(error);
                if (error instanceof Error) {
                    detail = error.message;
                }
                if (isPluginRequiresIsolationError(error)) {
                    logger.error(error);
                } else {
                    logger.warn(`Device ${device.type} failed to load: ${detail}`);
                }
                // A degraded device is still missing from the render, so the
                // user has to hear about it from the export, not the console.
                context.onWarning?.(
                    `Device "${device.type}" on track "${trackLabel}" could not be loaded and is missing from ` +
                        `the export: ${detail}`
                );
                releasePendingStrategy(state.pending, logger);
                state.pending = undefined;
                continue;
            }
        }

        const dn = strategy.node;

        // Instrument devices (Fermenter, Toaster, Levain) have 0 inputs — they
        // are audio sources, not pass-through effects. Route their output INTO
        // the current chain position (trackGain) so:
        //   Instrument.output → trackGain → [effects] → trackPan → destination
        // This preserves gain/pan automation on the instrument's output.
        const isWorklet = typeof AudioWorkletNode !== 'undefined' && dn.inputNode instanceof AudioWorkletNode;
        const isSourceNode = isWorklet && dn.inputNode.numberOfInputs === 0;
        if (isSourceNode) {
            // `prev` may be an effect's own wet/dry merger with its two internal
            // inputs already full. A fresh unity mix keeps both that unmanaged
            // input count and the connector's leaf from ever exceeding two.
            const mix = ctx.createGain();
            mix.gain.value = 1;
            prev.connect(mix);
            sum.connect(dn.outputNode, mix);
            prev = mix;
        } else {
            prev.connect(dn.inputNode);
            prev = dn.outputNode;
        }

        state.entries.push({
            deviceId: device.id,
            deviceType: device.type,
            node: dn,
            strategy,
            contributesAudio,
            ...(releaseWithheld ? { releaseWithheld: true as const } : {}),
            // Proxies for legacy support (to be phased out completely soon)
            nativeDsp: {
                setParam: (name, value) => strategy.setParam(name, value),
                setBypass: (bypassed) => strategy.setBypass?.(bypassed),
            },
            // Only devices that actually voice notes get a note surface.
            // Attaching it unconditionally made every first device in a
            // chain look like an instrument to the offline scheduler, so
            // a MIDI track carrying only effects routed its notes into a
            // no-op instead of the fallback synth.
            //
            // The gate is the strategy's own `acceptsNotes` declaration,
            // not `strategy.noteOn`. Reading the method back only looked
            // like the same question: `NativeDspDeviceStrategy` declares
            // `noteOn` on its prototype and forwards to an optional one
            // on the DSP node, so the check passed for every native
            // effect — Gluten, Proof, Bacteria — and the first of them
            // in a rack took the track's notes into a no-op while the
            // real instrument behind it rendered silent.
            instrumentControls: strategy.acceptsNotes
                ? {
                      noteOn: (request) => strategy.noteOn?.(request),
                      noteOff: (request) => strategy.noteOff?.(request),
                  }
                : undefined,
        });
        state.pending = undefined;
    }

    prev.connect(outputNode);
    return state.entries;
}

/**
 * Build an audio device chain, connecting devices between input and output nodes.
 *
 * Supports three device backends via the unified DeviceFactoryRegistry:
 * 1. Built-in Web Audio devices (synchronous)
 * 2. Faust DSP devices (async compilation + AudioWorkletNode)
 * 3. Native Rust/WASM DSP devices (async WASM init + AudioWorkletNode)
 *
 * Device failures split three ways, and the split is about what the user loses,
 * not about which line threw:
 *
 * - Release admission refuses the device before construction. A withheld device
 *   is not a device that failed. The device
 *   stays in the chain as a silent stand-in, so the offline scheduler still
 *   sees an instrument and does not substitute the fallback synth for it. See
 *   `createWithheldDeviceStrategy`.
 * - The product claims this device and we cannot render it offline
 *   (`UnsupportedDeviceTypeError` on a type listed in
 *   `unrenderableCatalogDeviceTypes`). The export fails. It used to warn and
 *   continue, which produced a file that did not contain what the session
 *   plays: the device was dropped, and because `scheduleTrackClips` then found
 *   no `instrumentControls`, an unrenderable *instrument* came back as the
 *   builtin fallback synth (sawtooth at 0.3) — wrong in a way that sounds
 *   deliberate. A render must contain what playback contains.
 * - An `external-plugin` device whose instance is loaded on the desktop
 *   runtime (`isEngineHostedPluginDeviceType` and
 *   `readLoadedExternalInstanceIds`) is the same refusal for a different
 *   reason: it is not a coverage hole, it is a device family this render path
 *   cannot reach at all. A loaded instance is *not* silent in live playback —
 *   once the engine attaches it, the native engine hosts and sounds it inline
 *   on its own audio callback, with the Web Audio graph carrying only a unity
 *   pass-through — so dropping it here would diverge from what the session
 *   actually plays, worst of all on freeze, where the resulting dry render
 *   replaces the audible track. A plugin loaded while the transport is parked
 *   has not attached yet but sounds on the very next Play, so the refusal
 *   keys on the load, not the narrower attach state. A desktop export reaches
 *   a loaded hosted effect through the native render instead, which prints it
 *   from an offline instance of its own (#4592); every render that still runs
 *   here — freeze, bounce, stems, a declined native export, a hosted
 *   instrument — refuses it.
 *
 *   The load state is the whole test, not the device type: a duplicated
 *   track, a track template and a browser-build project (whose `loadPlugin`
 *   stub writes a snapshot but never sounds, so the desktop-runtime gate
 *   excludes it) all carry the device with nothing loaded, and `TrackNode`
 *   gives it a unity pass-through that sounds nothing live either. Those
 *   degrade with the warning, exactly like the never-claimed types below.
 * - A musician export refuses a failed, audible Faust device, including setup.
 *   Its policy is explicit so freeze, preview and agent renders keep their degradation.
 * - A failed device the render compensated by refuses too, on a strip that
 *   contributes audio. The mix plan is resolved before any chain is built, so
 *   the other strips are already aligned to the device's latency; a file
 *   without it prints them early by that figure. The compensated figure, not
 *   the error's shape, decides, so every failure route refuses alike.
 * - Everything else degrades and reaches the user through the export warning
 *   channel instead of only the log: a real implementation that failed at
 *   runtime (missing WASM asset, unavailable worklet, or a Faust compile error
 *   on a degradable caller), and
 *   a device type the product does not claim at all. The latter is silent in
 *   live playback too — `TrackNode` returns without a node when no descriptor
 *   matches — so dropping it offline matches playback rather than diverging
 *   from it. Refusing there would make a project unexportable over a device it
 *   never sounded. (A stale factory-preset display name, e.g. `Drum Comp`, is
 *   this case, not the plugin case above.)
 *
 * Device types rendered by another offline path never reach either branch; see
 * `isNodelessOfflineDeviceType`.
 */
function destroyStrategyQuietly(
    strategy: AudioDeviceStrategy,
    device: Device,
    logger: { warn: (message: string) => void }
): void {
    try {
        strategy.destroy?.();
    } catch (teardownError) {
        logger.warn(`Device ${device.type} (${device.id}) threw during setup teardown: ${String(teardownError)}`);
    }
}

async function createAndHydrateOfflineDevice({
    ctx,
    device,
    context,
    trackLabel,
    refuseFaustFailure,
    logger,
}: {
    ctx: BaseAudioContext;
    device: Device;
    context: BuildDeviceChainContext;
    trackLabel: string;
    refuseFaustFailure: boolean;
    logger: { warn: (message: string) => void };
}): Promise<AudioDeviceStrategy> {
    const hydrationState = { completed: false };
    const prepare = resolveCapturedOfflineSetup(context.instruments, device.id);
    const refuseFailure = refuseFaustFailure || device.type === DEVICE_TYPE_IDS.grinder;
    function warnAboutLevainFailure(error: unknown): void {
        const detail = error instanceof Error ? error.message : String(error);
        context.onWarning?.(
            `Track "${trackLabel}" could not render device "${device.name}" (${device.type}): ${detail}. ` +
                'The device renders silent in the export.'
        );
    }
    function runSetup(port: MessagePort, applyPatch?: (patch: Record<string, unknown>) => void): Promise<void> {
        return runOfflineInstrumentSetup({
            device,
            port,
            applyPatch,
            logger,
            prepare,
            signal: context.cancellationSignal,
            refuseFailure,
            onFailure: device.type === DEVICE_TYPE_IDS.levain ? warnAboutLevainFailure : undefined,
        });
    }

    let strategy: AudioDeviceStrategy;
    if (device.type === DEVICE_TYPE_IDS.grinder) {
        strategy = await deviceRegistry.createDevice(ctx, device, async ({ port, applyPatch }) => {
            hydrationState.completed = true;
            await runSetup(port, applyPatch);
        });
    } else {
        strategy = await deviceRegistry.createDevice(ctx, device);
    }

    if (hydrationState.completed) {
        return strategy;
    }
    try {
        const workletPort = resolveWorkletPort(strategy.node.inputNode);
        if (!workletPort) {
            return strategy;
        }
        await runSetup(workletPort);
    } catch (error) {
        destroyStrategyQuietly(strategy, device, logger);
        if (device.type === DEVICE_TYPE_IDS.grinder && !isOfflineGrinderSetupError(error)) {
            throw createOfflineGrinderSetupError(error);
        }
        throw error;
    }
    return strategy;
}

export const buildDeviceChain = inject({ logger })(
    ({ logger }) =>
        async function buildDeviceChain(
            ctx: BaseAudioContext,
            devices: Device[],
            inputNode: AudioNode,
            outputNode: AudioNode,
            context: BuildDeviceChainContext = {}
        ): Promise<BuildDeviceChainOutput> {
            const trackLabel = context.trackName ?? 'unknown track';
            const contributesAudio = context.contributesAudio ?? true;
            // Some devices render offline through the note or kit scheduler and
            // deliberately have no audio-node factory. They are named and
            // justified individually — an unlisted type that cannot be built is
            // a defect, not something to route around.
            const activeDevices = devices
                .filter((device) => !device.bypassed && !isNodelessOfflineDeviceType(device.type))
                .map((device) => {
                    const parameterValues = engineParameterAdmissionRegistry.resolve(device);
                    if (parameterValues === device.parameterValues) {
                        return device;
                    }
                    return { ...device, parameterValues };
                });
            if (activeDevices.length === 0) {
                inputNode.connect(outputNode);
                return [];
            }

            // One snapshot for the whole chain, so every device in a rack is
            // judged against the same engine state. Taken here rather than per
            // device: the set is rebuilt from the store on each read, and a
            // rack that straddled two reads could refuse over one device and
            // degrade over another for reasons the user cannot see.
            const loadedInstanceIds = context.loadedExternalInstanceIds ?? readLoadedExternalInstanceIds();
            // Static for the whole chain build too — the browser build's
            // `loadPlugin` stub writes a snapshot that never sounds, so a
            // loaded instance only means something live on the desktop runtime.
            const onDesktopRuntime = isDesktopExternalPluginRuntime();

            const state: ChainAssemblyState = { entries: [] };

            try {
                return await assembleChain({
                    ctx,
                    activeDevices,
                    inputNode,
                    outputNode,
                    context,
                    trackLabel,
                    contributesAudio,
                    loadedInstanceIds,
                    onDesktopRuntime,
                    state,
                    logger,
                });
            } catch (error) {
                releaseBuiltStrategies(state.entries, logger);
                releasePendingStrategy(state.pending, logger);
                throw error;
            }
        }
);
