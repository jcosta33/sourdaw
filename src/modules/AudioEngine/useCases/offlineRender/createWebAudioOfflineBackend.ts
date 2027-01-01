/**
 * The Web Audio offline renderer, behind {@link AudioGraphBackend}.
 *
 * Every law in this file arrived by being **moved**, not written: the strip is
 * `createOfflineTrackStrip`, the chain is `buildDeviceChain`, the output route
 * and the send wiring are the two loops `renderOffline` used to run inline, and
 * the clip envelope is `scheduleOfflineClipSource`. The point of the exercise is
 * that the contract can carry what the export already does without any of it
 * changing shape — an export rendered through this backend is the same graph,
 * node for node, that an export rendered before it was.
 *
 * ── What it refuses, and why refusing is the honest answer ────────────────
 *
 * An `OfflineAudioContext` builds its graph once and renders it faster than
 * real time. There is no rack to splice a device into while it plays and no
 * playhead to move. Those commands are therefore **rejected** rather than
 * accepted-and-ignored: a caller that assumed a bounce could seek finds out
 * from the result instead of from a silent file.
 *
 * ── The web-only surface ──────────────────────────────────────────────────
 *
 * {@link WebAudioOfflineBackend} adds node accessors the contract deliberately
 * has none of. They exist because the rest of the export — sidechain routing,
 * Toaster pad routing, clip and note scheduling — reaches into the strip
 * directly, and pretending otherwise in this slice would mean rewriting those
 * paths rather than routing this one. They are the *implementation's* surface,
 * not the seam's, and a native backend answers none of them.
 */

import {
    clampFaderGain,
    DEFAULT_PAN_LAW_DB,
    PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS,
    panLawCompensationGain,
    toStereoPan,
    type PanLawDb,
} from '#/utils/audioLevelLaw';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphClipPlayback,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
    type AudioGraphCorrelation,
    type AudioGraphDeviceParameterTarget,
    type AudioGraphParameterWrite,
    type AudioGraphRouteTarget,
    type AudioGraphStepWrite,
    type AudioGraphStripParameterTarget,
    type AudioGraphStripReport,
} from '../../models/AudioGraphBackend';
import { type DeviceNodeEntry, type BuildDeviceChainContext } from '../buildDeviceChain';
import { panLawState } from '../engineAccess/panLawState';

import { connectOfflineRouteWithDelay } from './connectOfflineRouteWithDelay';
import { createOfflineBusStrip } from './createOfflineBusStrip';
import { createOfflineTrackStrip } from './createOfflineTrackStrip';
import { createWebAudioOfflineVcaState } from './createWebAudioOfflineVcaState';
import { destroyOfflineDeviceStrategies } from './destroyOfflineDeviceStrategies';
import { scheduleOfflineClipSource } from './scheduleOfflineClipSource';
import { type OfflineBusStrip, type OfflineTrackStrip } from './types';

/** The key a send's level parameter is filed under, per track. */
function sendParameterKey(busId: string): string {
    return `send:${busId}`;
}

export type WebAudioOfflineBackendDeps = Pick<
    BuildDeviceChainContext,
    'instruments' | 'loadedExternalInstanceIds' | 'refuseFailedFaustDevices' | 'deviceLatencyMs'
> & {
    /** The render's context. Every node this backend builds belongs to it. */
    context: OfflineAudioContext;
    /** Where a strip routed to `master` lands. */
    masterNode: AudioNode;
    /** The export's user-visible warning channel, for degraded devices. */
    onWarning?: (message: string) => void;
    /**
     * Composition-owned staleness check for a correlated batch, mirroring
     * `RuntimeGraphProjectRevisionValidator`. A render of a snapshot passes no
     * correlation and needs none; a caller that does pass one gets it checked.
     */
    acceptCorrelation?: (correlation: AudioGraphCorrelation) => boolean;
    /**
     * The owning render's cancellation signal (#4440), passed into every strip
     * this backend builds so instrument preparation can abort at cancellation.
     */
    cancellationSignal?: AbortSignal;
    /** Optional PDC output route delay (seconds) applied after `strip.outputNode`. */
    getOutputRouteDelaySeconds?: (trackId: string) => number;
    /** Optional PDC send route delay (seconds) applied after `sendGain`. */
    getSendRouteDelaySeconds?: (sourceTrackId: string, busId: string) => number;
};

export type WebAudioOfflineBackend = AudioGraphBackend & {
    /** The nodes a strip is made of, for the export paths that wire into it. */
    getTrackStrip: (trackId: string) => OfflineTrackStrip | undefined;
    getBusStrip: (busId: string) => OfflineBusStrip | undefined;
    /** The output PDC delay node inserted for `trackId`, if any. */
    getOutputDelayNode: (trackId: string) => DelayNode | undefined;
    /** Send level params by `send:<busId>`, as the automation scheduler wants them. */
    getSendAutomationParams: (trackId: string) => ReadonlyMap<string, AudioParam> | undefined;
    /** Every device this backend built, by track, for runtime-failure collection. */
    getDeviceEntriesByTrack: () => ReadonlyMap<string, DeviceNodeEntry[]>;
};

/** Command kinds an offline render cannot answer, with the reason a caller needs. */
const UNSUPPORTED_COMMAND_REASONS: Partial<Record<AudioGraphCommand['kind'], string>> = {
    'set-track-input-monitoring': 'an offline render cannot open live input',
    'release-track-input-carrier': 'an offline render does not carry live input',
    'start-grand-boule-preview': 'a Grand Boule preview requires a live native graph',
    'release-grand-boule-preview': 'a Grand Boule preview requires a live native graph',
    'set-grinder-model': 'native prepared NAM operations cannot be executed by the web offline backend',
    'insert-device': 'an offline render builds each device chain once, at strip creation',
    'remove-device': 'an offline render builds each device chain once, at strip creation',
    'connect-clap-aux-return': 'CLAP auxiliary returns require native desktop playback',
    'disconnect-clap-aux-return': 'CLAP auxiliary returns require native desktop playback',
    'clear-clips': 'an offline render schedules each clip once and never re-places a programme',
    'set-transport': "an offline render's transport is fixed by the region it was created for",
    'set-transport-maps': 'an offline render has a fixed tempo map and no live loop region',
    'set-monitor-shadow': 'an offline render has no monitor to shadow: its output is the file, not a speaker',
    'set-master-gain': 'an offline render applies the master level itself, from the project',
    'set-strip-vca-multiplier': 'live VCA changes require a cancelable native queue; offline folds its captured state',
};

/**
 * Why this backend cannot apply `command`, or `null` when it can.
 *
 * Kind alone does not decide it: this backend's material *is* an `AudioBuffer`,
 * so a playback carrying only a `sourceId` names material it has no pool to
 * resolve against. Refusing says so; scheduling nothing would render a rest
 * that reads as a correct file.
 */
function describeUnsupported(command: AudioGraphCommand): string | null {
    if (command.kind === 'hosted-parameter-touch') {
        return 'hosted Touch recording requires the live native callback';
    }
    const byKind = UNSUPPORTED_COMMAND_REASONS[command.kind];
    if (byKind) {
        return byKind;
    }
    if (command.kind === 'write-device-parameter' && command.write.shape === 'hold') {
        return 'device Hold requires a cancelable native queue; the offline device setter has no stamped tail';
    }
    if (command.kind === 'schedule-clip' && command.playback.window !== undefined) {
        return 'a clip window is a part cut from a native playback, at a loop seam or a region end; this carrier plays whole playbacks only';
    }
    if (command.kind === 'schedule-clip' && !command.playback.source.buffer) {
        return `this backend resolves clip material from a decoded buffer, and source "${command.playback.source.sourceId}" carried none`;
    }
    return null;
}

export function createWebAudioOfflineBackend(deps: WebAudioOfflineBackendDeps): WebAudioOfflineBackend {
    const { context, masterNode, onWarning, acceptCorrelation } = deps;
    const sum = offlineDeterministicSum(context);

    const trackStrips = new Map<string, OfflineTrackStrip>();
    const busStrips = new Map<string, OfflineBusStrip>();
    const deviceEntriesByTrack = new Map<string, DeviceNodeEntry[]>();
    const sendGainsByTrack = new Map<string, Map<string, GainNode>>();
    const sendEdgeNodesByTrack = new Map<string, Map<string, AudioNode>>();
    const sendParamsByTrack = new Map<string, Map<string, AudioParam>>();
    const outputDelayNodesByTrack = new Map<string, DelayNode>();
    const vcaState = createWebAudioOfflineVcaState(trackStrips);
    const bypassedPanLawTracks = new Set<string>();
    const lastScheduledStereoPanByTrack = new Map<string, number>();
    let panLawDb: PanLawDb = panLawState.panLawDb;
    let runtimeRevision = 0;
    let disposed = false;

    function resolveRouteTarget(target: AudioGraphRouteTarget): AudioNode {
        if (target.kind === 'bus') {
            // The unresolved cases fall back to master rather than dropping the
            // strip's audio: an export that loses a track because its output
            // names something the render did not build is a silently wrong
            // file, and a track summed to master is a wrong mix the user hears.
            return busStrips.get(target.busId)?.gainNode ?? masterNode;
        }
        if (target.kind === 'track') {
            return trackStrips.get(target.trackId)?.inputNode ?? masterNode;
        }
        return masterNode;
    }

    function resolveParameter(
        target: Exclude<AudioGraphStripParameterTarget, { kind: 'vca-fader' }>
    ): { param: AudioParam; toNodeValue: (value: number) => number } | null {
        const strip = trackStrips.get(target.trackId);
        if (!strip) {
            return null;
        }
        switch (target.kind) {
            case 'track-fader':
                return {
                    param: strip.faderNode.gain,
                    toNodeValue: clampFaderGain,
                };
            case 'track-pan':
                return {
                    param: strip.panNode.pan,
                    toNodeValue: toStereoPan,
                };
            case 'track-mute-gate':
                return { param: strip.postFaderGain.gain, toNodeValue: (value) => value };
            case 'track-solo-gate':
                return { param: strip.preFaderTap.gain, toNodeValue: (value) => value };
            case 'track-send-level': {
                const param = sendParamsByTrack.get(target.trackId)?.get(sendParameterKey(target.busId));
                if (!param) {
                    return null;
                }
                return { param, toNodeValue: (value) => Math.max(0, Math.min(1, value)) };
            }
        }
        const unhandled: never = target;
        throw new Error(`unhandled parameter target: ${JSON.stringify(unhandled)}`);
    }

    function applyParameterWrite(
        param: AudioParam,
        write: AudioGraphParameterWrite,
        toNodeValue: (value: number) => number
    ): void {
        switch (write.shape) {
            case 'step':
                param.setValueAtTime(toNodeValue(write.value), write.time);
                return;
            case 'ramp-to':
                // Cancel and replace: re-anchor at where the parameter actually
                // is and drop stale future events, so each write continues the
                // trajectory rather than compounding onto an older target.
                param.cancelScheduledValues(write.startTime);
                param.setValueAtTime(param.value, write.startTime);
                param.linearRampToValueAtTime(toNodeValue(write.value), write.landTime);
                return;
            case 'smoothed':
                param.setTargetAtTime(toNodeValue(write.value), write.time, write.timeConstantSeconds);
                return;
            case 'hold':
                param.cancelScheduledValues(write.time);
                param.setValueAtTime(param.value, write.time);
                return;
        }
    }

    function applyPanLawParameterWrite(
        param: AudioParam,
        write: AudioGraphParameterWrite,
        startPan: number
    ): void {
        switch (write.shape) {
            case 'step':
                param.setValueAtTime(panLawCompensationGain(toStereoPan(write.value), panLawDb), write.time);
                return;
            case 'ramp-to': {
                const endPan = toStereoPan(write.value);
                param.cancelScheduledValues(write.startTime);
                param.setValueAtTime(panLawCompensationGain(startPan, panLawDb), write.startTime);
                const duration = write.landTime - write.startTime;
                if (duration > PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS) {
                    const steps = Math.ceil(duration / PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS);
                    for (let step = 1; step <= steps; step++) {
                        const fraction = step / steps;
                        const interpPan = startPan + (endPan - startPan) * fraction;
                        const interpTime = write.startTime + duration * fraction;
                        param.linearRampToValueAtTime(panLawCompensationGain(interpPan, panLawDb), interpTime);
                    }
                } else {
                    param.linearRampToValueAtTime(panLawCompensationGain(endPan, panLawDb), write.landTime);
                }
                return;
            }
            case 'smoothed':
                param.setTargetAtTime(
                    panLawCompensationGain(toStereoPan(write.value), panLawDb),
                    write.time,
                    write.timeConstantSeconds
                );
                return;
            case 'hold':
                param.cancelScheduledValues(write.time);
                param.setValueAtTime(panLawCompensationGain(startPan, panLawDb), write.time);
                return;
        }
    }

    function writeDeviceParameter(target: AudioGraphDeviceParameterTarget, write: AudioGraphStepWrite): void {
        // No shape guard: the contract pairs a device-parameter target with a
        // step write and nothing else, so the discard this used to perform is
        // now a compile error at the caller instead of a silent no-op here.
        const entry = deviceEntriesByTrack
            .get(target.trackId)
            ?.find((candidate) => candidate.deviceId === target.deviceId);
        entry?.strategy.setParam(target.parameterId, write.value);
    }

    function scheduleClip(playback: AudioGraphClipPlayback): void {
        const strip = trackStrips.get(playback.trackId);
        const buffer = playback.source.buffer;
        if (!strip || !buffer) {
            // A missing buffer is refused ahead of application and unreachable
            // here. A missing strip is the same skip `add-send` performs for an
            // unknown bus: nowhere to put the audio, and no graph to corrupt.
            return;
        }
        scheduleOfflineClipSource({
            context,
            destinationNode: strip.inputNode,
            buffer,
            startSec: playback.startTime,
            bufferOffsetSec: playback.sourceOffsetSeconds,
            playDuration: playback.durationSeconds,
            playbackRate: playback.playbackRate,
            clipGainValue: playback.gain,
            envelope: playback.envelope,
            // A fade with no absolute time on it is the anti-click micro-fade;
            // the scheduler reads an absent time as exactly that, so the
            // contract's optional time passes straight through.
            fadeIn: playback.fade.fadeIn ? { userEndSec: playback.fade.fadeIn.reachesFullAt } : undefined,
            fadeOut: playback.fade.fadeOut ? { userStartSec: playback.fade.fadeOut.beginsAt } : undefined,
            microFadeSeconds: playback.fade.microFadeSeconds,
        });
    }

    async function applyCommand(command: AudioGraphCommand): Promise<AudioGraphStripReport | null> {
        switch (command.kind) {
            case 'create-track-strip':
            case 'create-bus-strip': {
                const id = command.kind === 'create-track-strip' ? command.trackId : command.busId;
                const bypassPanLaw = command.kind === 'create-track-strip' && command.bypassPanLaw === true;
                if (bypassPanLaw) {
                    bypassedPanLawTracks.add(id);
                } else {
                    bypassedPanLawTracks.delete(id);
                }
                const { vcaMultiplier, effectiveMuted } = vcaState.resolveInitialStrip(command.state);
                const strip = await createOfflineTrackStrip(
                    context,
                    {
                        id,
                        name: command.name,
                        gain: command.state.gain,
                        muted: effectiveMuted,
                        pan: command.state.pan,
                        devices: [...command.devices],
                    },
                    {
                        honorMuted: command.honorMuted,
                        instruments: deps.instruments,
                        loadedExternalInstanceIds: deps.loadedExternalInstanceIds,
                        vcaMultiplier,
                        onWarning,
                        contributesAudio: command.contributesAudio,
                        cancellationSignal: deps.cancellationSignal,
                        refuseFailedFaustDevices: deps.refuseFailedFaustDevices,
                        deviceLatencyMs: deps.deviceLatencyMs,
                        panLawDb,
                        bypassPanLaw,
                    }
                );
                if (command.state.soloGated) {
                    strip.preFaderTap.gain.value = 0;
                }
                trackStrips.set(strip.trackId, strip);
                lastScheduledStereoPanByTrack.set(strip.trackId, toStereoPan(command.state.pan));
                deviceEntriesByTrack.set(strip.trackId, strip.deviceEntries);
                vcaState.registerStrip(strip.trackId, command.state, command.honorMuted);
                if (command.kind === 'create-bus-strip') {
                    busStrips.set(strip.trackId, createOfflineBusStrip(strip));
                }
                return {
                    kind: command.kind === 'create-track-strip' ? 'track' : 'bus',
                    id: strip.trackId,
                    deviceIds: strip.deviceEntries.map((entry) => entry.deviceId),
                };
            }
            case 'create-vca-track':
            case 'remove-vca-track':
            case 'set-vca-multiplier':
            case 'set-vca-mute':
            case 'set-vca-solo':
            case 'set-strip-vca-assignment':
            case 'set-strip-solo':
            case 'set-strip-solo-safe':
                vcaState.applyCommand(command);
                return null;
            case 'set-track-output': {
                const strip = trackStrips.get(command.trackId);
                if (strip) {
                    const delayNode = connectOfflineRouteWithDelay({
                        context,
                        source: strip.outputNode,
                        destination: resolveRouteTarget(command.target),
                        delaySeconds: deps.getOutputRouteDelaySeconds?.(command.trackId) ?? 0,
                        sum,
                    });
                    if (delayNode) {
                        outputDelayNodesByTrack.set(command.trackId, delayNode);
                    } else {
                        outputDelayNodesByTrack.delete(command.trackId);
                    }
                }
                return null;
            }
            case 'add-send': {
                const strip = trackStrips.get(command.trackId);
                const busStrip = busStrips.get(command.busId);
                if (!strip || !busStrip) {
                    // A send to a bus this render did not build has nowhere to
                    // go and is silent live too, so it is skipped rather than
                    // refused.
                    return null;
                }
                const sendGain = context.createGain();
                sendGain.gain.value = Math.max(0, Math.min(1, command.level));
                const tapNode = command.tap === 'pre-fader' ? strip.preFaderTap : strip.outputNode;
                tapNode.connect(sendGain);
                const sendDelay = connectOfflineRouteWithDelay({
                    context,
                    source: sendGain,
                    destination: busStrip.gainNode,
                    delaySeconds: deps.getSendRouteDelaySeconds?.(command.trackId, command.busId) ?? 0,
                    sum,
                });

                const key = sendParameterKey(command.busId);
                let gains = sendGainsByTrack.get(command.trackId);
                if (!gains) {
                    gains = new Map<string, GainNode>();
                    sendGainsByTrack.set(command.trackId, gains);
                }
                gains.set(key, sendGain);

                let edgeNodes = sendEdgeNodesByTrack.get(command.trackId);
                if (!edgeNodes) {
                    edgeNodes = new Map<string, AudioNode>();
                    sendEdgeNodesByTrack.set(command.trackId, edgeNodes);
                }
                edgeNodes.set(key, sendDelay ?? sendGain);

                let params = sendParamsByTrack.get(command.trackId);
                if (!params) {
                    params = new Map<string, AudioParam>();
                    sendParamsByTrack.set(command.trackId, params);
                }
                params.set(key, sendGain.gain);
                return null;
            }
            case 'remove-send': {
                const key = sendParameterKey(command.busId);
                const sendGain = sendGainsByTrack.get(command.trackId)?.get(key);
                const edgeNode = sendEdgeNodesByTrack.get(command.trackId)?.get(key) ?? sendGain;
                const busStrip = busStrips.get(command.busId);
                if (edgeNode && busStrip) {
                    sum.disconnect(edgeNode, busStrip.gainNode);
                }
                if (sendGain && edgeNode && edgeNode !== sendGain) {
                    sendGain.disconnect(edgeNode);
                }
                sendGainsByTrack.get(command.trackId)?.delete(key);
                sendEdgeNodesByTrack.get(command.trackId)?.delete(key);
                sendParamsByTrack.get(command.trackId)?.delete(key);
                return null;
            }
            case 'write-parameter': {
                if (command.target.kind === 'vca-fader') {
                    vcaState.applyFaderWrite(command.target.vcaId, command.write, applyParameterWrite);
                    return null;
                }
                const resolved = resolveParameter(command.target);
                if (!resolved) {
                    return null;
                }
                const isTrackPan = command.target.kind === 'track-pan';
                const panTrackId = isTrackPan ? command.target.trackId : undefined;
                const startPan =
                    panTrackId !== undefined
                        ? (lastScheduledStereoPanByTrack.get(panTrackId) ??
                          trackStrips.get(panTrackId)?.panNode.pan.value ??
                          0)
                        : 0;
                applyParameterWrite(resolved.param, command.write, resolved.toNodeValue);
                if (panTrackId !== undefined && command.write.shape !== 'hold') {
                    lastScheduledStereoPanByTrack.set(panTrackId, toStereoPan(command.write.value));
                }
                if (
                    panTrackId !== undefined &&
                    panLawDb !== DEFAULT_PAN_LAW_DB &&
                    !bypassedPanLawTracks.has(panTrackId)
                ) {
                    const strip = trackStrips.get(panTrackId);
                    if (strip) {
                        applyPanLawParameterWrite(strip.panLawGain.gain, command.write, startPan);
                    }
                }
                return null;
            }
            case 'set-pan-law': {
                panLawDb = command.panLawDb;
                for (const [trackId, strip] of trackStrips) {
                    if (!bypassedPanLawTracks.has(trackId)) {
                        const currentPan = lastScheduledStereoPanByTrack.get(trackId) ?? strip.panNode.pan.value;
                        strip.panLawGain.gain.value = panLawCompensationGain(currentPan, panLawDb);
                    }
                }
                return null;
            }
            case 'write-device-parameter':
                if (command.write.shape === 'hold') {
                    throw new Error('Device Hold must refuse before offline application');
                }
                writeDeviceParameter(command.target, command.write);
                return null;
            case 'hosted-parameter-touch':
                throw new Error('Hosted Touch recording requires the live native callback');
            case 'set-grinder-model':
                throw new Error('native NAM operation escaped whole-batch refusal');
            case 'connect-clap-aux-return':
            case 'disconnect-clap-aux-return':
                throw new Error('CLAP auxiliary return command escaped whole-batch refusal');
            case 'set-device-parameters':
                // An immediate patch load addresses a native built-in, and only
                // a strip the native engine carries holds one — so a producer
                // never aims one here.
                return null;
            case 'set-device-bypass':
                // A live bypass toggle addresses the engine's carried body, and
                // this carrier builds each device's bypass from the strip's
                // devices at creation — so a producer never aims one here.
                return null;
            case 'set-device-mod-assignments':
                // A live modulation-assignment edit addresses the native
                // engine's carried body, and this carrier builds a bacteria
                // device's table from the strip's own devices at creation
                // (`modAssignments`) — so a producer never aims one here.
                return null;
            case 'schedule-clip':
                scheduleClip(command.playback);
                return null;
            case 'schedule-midi':
            case 'clear-midi':
                // This carrier voices MIDI through its own device scheduler, and
                // only a strip the native engine carries stores notes on an
                // engine instrument — so a producer never aims one here.
                return null;
            case 'send-midi-note':
            case 'send-midi-channel':
            case 'chase-midi-channel':
            case 'release-live-holds':
            case 'send-midi-control':
                // An offline render has no player: no live keys, and no foot on
                // a pedal, so there is nothing to release. A message with no timeline position has no frame
                // this carrier could place it on.
                return null;
            case 'insert-device':
            case 'remove-device':
            case 'clear-clips':
            case 'start-grand-boule-preview':
            case 'release-grand-boule-preview':
            case 'set-transport':
            case 'set-transport-maps':
            case 'set-monitor-shadow':
            case 'set-track-input-monitoring':
            case 'release-track-input-carrier':
            case 'set-master-gain':
            case 'set-strip-vca-multiplier':
                // Refused ahead of application; unreachable here.
                return null;
        }
        // Unreachable while the switch covers the union. Typed `never` so a
        // command added to the contract fails the typecheck here rather than
        // being silently dropped mid-batch.
        const unhandled: never = command;
        throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
    }

    const backendId = 'web-audio/offline';

    return {
        backendId,

        async apply(batch: AudioGraphCommandBatch): Promise<AudioGraphApplyResult> {
            if (disposed) {
                return { acceptance: 'rejected', application: 'not-applied', reason: 'backend disposed' };
            }
            if (batch.schemaVersion !== 1) {
                return {
                    acceptance: 'rejected',
                    application: 'not-applied',
                    reason: `unsupported command schema version ${String(batch.schemaVersion)}`,
                };
            }
            if (batch.correlation && acceptCorrelation && !acceptCorrelation(batch.correlation)) {
                return {
                    acceptance: 'rejected',
                    application: 'not-applied',
                    reason: `batch correlated to project revision ${batch.correlation.projectRevision} is stale`,
                };
            }
            // Refuse the whole batch before touching the graph. A topology half
            // applied because the fourth command was unsupported is worse than
            // one not applied at all, and the caller cannot tell the two apart
            // from a result that says only "rejected".
            for (const command of batch.commands) {
                const reason = describeUnsupported(command);
                if (reason) {
                    return {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: `${backendId} cannot apply "${command.kind}": ${reason}`,
                    };
                }
            }

            // The touched-strip report law (`AudioGraphStripReport`) is
            // satisfied here by refusal: this backend refuses `insert-device`
            // and `remove-device` outright (above), so the only chain-touching
            // commands it can apply are the creates — whose reports
            // `applyCommand` answers. Widening the reports without widening
            // the vocabulary would be dead code reporting strips no command
            // here can touch.
            const reports: AudioGraphStripReport[] = [];
            for (const command of batch.commands) {
                // Deliberately not caught. A device the product claims and this
                // renderer cannot build fails the export, and swallowing that
                // into a result would hand the user a file missing the device
                // while reporting success.
                const report = await applyCommand(command);
                if (report) {
                    reports.push(report);
                }
            }
            runtimeRevision += 1;
            return {
                acceptance: 'accepted',
                application: 'applied',
                ...(batch.correlation ? { correlation: batch.correlation } : {}),
                runtimeRevision,
                reports,
            };
        },

        dispose(): void {
            if (disposed) {
                return;
            }
            disposed = true;
            destroyOfflineDeviceStrategies(deviceEntriesByTrack);
        },

        getTrackStrip: (trackId) => trackStrips.get(trackId),
        getBusStrip: (busId) => busStrips.get(busId),
        getOutputDelayNode: (trackId) => outputDelayNodesByTrack.get(trackId),
        getSendAutomationParams: (trackId) => sendParamsByTrack.get(trackId),
        getDeviceEntriesByTrack: () => deviceEntriesByTrack,
    };
}
