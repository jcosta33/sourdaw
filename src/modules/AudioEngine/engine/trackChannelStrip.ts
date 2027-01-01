import {
    clampFaderGain,
    configureDualMonoPannerInput,
    DEFAULT_PAN_LAW_DB,
    PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS,
    panLawCompensationGain,
    toStereoPan,
    type PanLawDb,
} from '#/utils/audioLevelLaw';
import { hasSharedArrayBuffer } from '#/utils/capabilities';

import { createAnalyserFallbackMeter, type AnalyserFallbackMeter } from './analyserFallbackMeter';
import { rampAudioGate, transitionSoloCarrierGate } from './rampAudioGate';

import type { SendNode, TrackChannelStrip } from '../models/AudioEngineState';

/**
 * Minimum a-rate ramp span, in seconds, for a compensation-aligned automation
 * write (see `rampAutomationParam`). On a track that carries no PDC, the
 * requested land time equals `currentTime`; a zero-length ramp would step the
 * value — the very scheduler-grain stair-step RT-5 removes — so the ramp is
 * floored to this short glide instead. Sized at one scheduler grain so an
 * uncompensated track moves as smoothly as the old `setTargetAtTime(.., 0.01)`.
 */
const AUTOMATION_RAMP_MIN_SEC = 0.01;

export type TrackChannelStripHost = Readonly<{
    trackId: string;
    context: AudioContext;
    getSendsForTrack: (trackId: string) => SendNode[];
    getBusGainNode: (id: string) => GainNode | undefined;
    reconnectRoutingForTrack?: (trackId: string) => void;
    routeOutput: () => void;
    initialPanLawDb?: PanLawDb;
}>;

export type TrackChannelStripDisposeEffects = Readonly<{
    nodeDisconnects: Array<() => void>;
    gateDisconnects: Array<() => void>;
    meterEffects: Array<() => void>;
    fallbackMeterEffects: Array<() => void>;
}>;

type StripNodes = {
    preFaderTap: GainNode;
    gainNode: GainNode;
    faderNode: GainNode;
    vcaGainNode: GainNode;
    postFaderGain: GainNode;
    panNode: StereoPannerNode;
    panLawGain: GainNode;
    analyserNode: AnalyserNode;
    carrierGate: GainNode;
    postFaderSendGate: GainNode;
    preFaderSendGate: GainNode;
    meterNode: AudioWorkletNode | null;
    meterBuffer: Float32Array;
    fallbackMeter: AnalyserFallbackMeter | null;
};

export class TrackChannelStripOwner {
    public readonly strip: TrackChannelStrip;
    private readonly _host: TrackChannelStripHost;
    private _currentPan = 0;
    private _panLawDb: PanLawDb;
    /** When SAB is unavailable, getPeakLevel meters max(|L|, |R|) through this
     *  splitter-and-two-analysers fallback instead of the metering worklet. */
    private _analyserFallbackMeter: AnalyserFallbackMeter | null;

    constructor(host: TrackChannelStripHost) {
        this._host = host;
        this._panLawDb = host.initialPanLawDb ?? DEFAULT_PAN_LAW_DB;
        const built = buildTrackChannelStrip(host.trackId, host.context, this._panLawDb);
        this.strip = built.strip;
        this._analyserFallbackMeter = built.fallbackMeter;
    }

    public setGain(gain: number): void {
        this.strip.faderNode.gain.setTargetAtTime(clampFaderGain(gain), this._host.context.currentTime, 0.01);
    }

    public setVcaMultiplier(multiplier: number): void {
        const clamped = Number.isFinite(multiplier) && multiplier >= 0 ? multiplier : 1;
        this.strip.vcaGainNode.gain.setTargetAtTime(clamped, this._host.context.currentTime, 0.01);
    }

    public setPan(pan: number): void {
        const norm = toStereoPan(pan);
        this._currentPan = norm;
        const now = this._host.context.currentTime;
        this.strip.panNode.pan.setTargetAtTime(norm, now, 0.01);
        this.strip.panLawGain.gain.setTargetAtTime(panLawCompensationGain(norm, this._panLawDb), now, 0.01);
    }

    public setPanLaw(panLawDb: PanLawDb): void {
        this._panLawDb = panLawDb;
        const now = this._host.context.currentTime;
        this.strip.panLawGain.gain.setTargetAtTime(
            panLawCompensationGain(this._currentPan, panLawDb),
            now,
            PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS
        );
    }

    /**
     * RT-5: sample-accurate, PDC-aligned automation write for the two track
     * families backed by a real native AudioParam — the fader `GainNode.gain`
     * and the `StereoPannerNode.pan`. `time` is the absolute context time at
     * which the value should be heard: the caller (Transport `applyAutomation`)
     * has already added the track's `getCompensationDelay`, so the automation
     * lands on the same delayed clock as the clips it shapes (scheduleAudioClips
     * uses the identical `getCurrentTime() + .. + compensation` mapping). Unlike
     * `setGain` (an immediate fader/VCA write anchored at `currentTime`), this
     * ramps a-rate to the target so the trajectory stays continuous across ticks
     * instead of stepping at the ~10ms scheduler grain.
     */
    public scheduleGainAutomation(gain: number, time: number): void {
        this.rampAutomationParam(this.strip.faderNode.gain, clampFaderGain(gain), time);
    }

    public scheduleVcaMultiplierAutomation(multiplier: number, time: number): void {
        const clamped = Number.isFinite(multiplier) && multiplier >= 0 ? multiplier : 1;
        this.rampAutomationParam(this.strip.vcaGainNode.gain, clamped, time);
    }

    /** RT-5 companion to {@link scheduleGainAutomation} for the panner. `pan` is
     *  the canonical −50..50 range `setPan` accepts; it is scaled to −1..1. */
    public schedulePanAutomation(pan: number, time: number): void {
        const norm = toStereoPan(pan);
        this._currentPan = norm;
        this.rampAutomationParam(this.strip.panNode.pan, norm, time);
        this.rampAutomationParam(this.strip.panLawGain.gain, panLawCompensationGain(norm, this._panLawDb), time);
    }

    /** PDC-aligned automation for one existing pre- or post-fader send. */
    public scheduleSendAutomation(busId: string, level: number, time: number): void {
        const send = this._host.getSendsForTrack(this._host.trackId).find((candidate) => candidate.busId === busId);
        if (!send) {
            return;
        }
        const clamped = Math.max(0, Math.min(1, level));
        send.level = clamped;
        if (!send.soloGated) {
            this.rampAutomationParam(send.gainNode.gain, clamped, time);
        }
    }

    private rampAutomationParam(param: AudioParam, value: number, time: number): void {
        const now = this._host.context.currentTime;
        // Never land before a minimum ramp past `now`: an uncompensated track
        // requests `time === now`, and a zero-length ramp would step.
        const landTime = Math.max(time, now + AUTOMATION_RAMP_MIN_SEC);
        // Re-anchor at the current value and drop stale future events so each
        // tick's ramp continues the trajectory rather than compounding onto an
        // older, already-scheduled target.
        param.cancelScheduledValues(now);
        param.setValueAtTime(param.value, now);
        param.linearRampToValueAtTime(value, landTime);
    }

    /**
     * RT-5: hold fader, pan, and send automation at their current values and drop any
     * pending scheduled automation ramp. Wired to transport stop so a ramp
     * scheduled toward a compensated future time does not keep gliding after
     * playback ends — the AudioParam analog of stopActiveSources' source
     * cleanup. Seek needs no equivalent: the scheduler keeps ticking, and the
     * next tick's rampAutomationParam re-anchors (cancelScheduledValues(now)),
     * dropping any stale ramp within one grain.
     */
    public cancelAutomationRamps(): void {
        const now = this._host.context.currentTime;
        const trackParams = [
            this.strip.faderNode.gain,
            this.strip.vcaGainNode.gain,
            this.strip.panNode.pan,
            this.strip.panLawGain.gain,
        ];
        for (const param of trackParams) {
            param.cancelScheduledValues(now);
            param.setValueAtTime(param.value, now);
        }
        for (const send of this._host.getSendsForTrack(this._host.trackId)) {
            const param = send.gainNode.gain;
            param.cancelScheduledValues(now);
            param.setValueAtTime(send.soloGated ? 0 : param.value, now);
        }
    }

    public setMute(muted: boolean): void {
        this.strip.muted = muted;
        this.strip.postFaderGain.gain.setTargetAtTime(muted ? 0 : 1, this._host.context.currentTime, 0.005);
    }

    /**
     * FX-8 — solo-in-place silencing, which is a different thing from the mute
     * button and must act at a different point of the strip.
     *
     * `setMute` zeroes `postFaderGain`, which sits downstream of `preFaderTap`.
     * That is deliberate: a pre-fader send is defined by tapping ahead of the
     * fader, and keeping it alive under mute is exactly what makes cue/monitor
     * sends work. But solo-in-place reuses that same mute path to silence every
     * track the engineer is *not* listening to, and those tracks then went on
     * feeding their pre-fader sends into the return buses — so soloing a vocal
     * still played the reverb tails of every "muted" track.
     *
     * The gate therefore closes `preFaderTap` itself. That node is upstream of
     * both send taps (`preFaderSendGate` / `carrierGate`), upstream of the
     * sidechain key tap, and — critically — upstream of where
     * `scheduleFrozenTrack` injects a frozen track's baked buffer, so a frozen
     * track is gated by the same single node as a live one. It is held
     * separately from `muted` so the two reasons never overwrite each other:
     * releasing solo restores the tap without touching a mute the user actually
     * pressed.
     */
    public setSoloGate(gated: boolean, options?: { directOutputMuted?: boolean }): void {
        const wasSoloGated = this.strip.soloGated;
        const directOutputMuted = options?.directOutputMuted ?? false;
        this.strip.soloGated = gated;
        this.strip.preFaderTap.gain.setTargetAtTime(gated ? 0 : 1, this._host.context.currentTime, 0.005);
        if (this.strip.directOutputMuted === directOutputMuted) {
            return;
        }
        const wasDirectOutputMuted = this.strip.directOutputMuted;
        this.strip.directOutputMuted = directOutputMuted;
        transitionSoloCarrierGate({
            gate: this.strip.carrierGate.gain,
            now: this._host.context.currentTime,
            wasSoloGated,
            gated,
            wasDirectOutputMuted,
            directOutputMuted,
            nativeCarried: this.strip.nativeCarried,
        });
    }

    /**
     * Silence this strip's Web Audio *exits* because the native engine is
     * sounding the track instead. Both gates sit at the very end of the strip —
     * the destination edge and the two send taps — and nowhere else, so the
     * whole chain upstream of them keeps rendering while they are closed:
     * meters and the analyser still read real levels, a Web Audio compressor on
     * some other track still receives this one's sidechain key, and a frozen
     * track's baked buffer still injects at `preFaderTap`. Gating at the head of
     * the strip would take all three away with the audio.
     *
     * Reopening is therefore just a gain ramp: when the native side declines the
     * track mid-stream, Web Audio resumes sounding it in place, with no chain
     * rebuild and no restart of anything already playing.
     *
     * The ramp is followed by an exact landing. `setTargetAtTime` approaches its
     * target asymptotically and never reaches it, and what a closed gate is
     * holding back here is not noise but a *correlated copy* of what the native
     * engine is playing — a residual at −60 dB against its own original combs
     * rather than disappearing under it. Ten time constants later the value is
     * pinned to the target outright, so a carried strip reaches true zero and a
     * released one reaches true unity.
     *
     * That landing is also why each call re-anchors first, exactly as
     * `rampAutomationParam` does. Reversals inside the landing window are the
     * normal case, not the exotic one: the session claims its strips before the
     * batch is applied and reopens them a bridge round trip later if the engine
     * declines. Left scheduled, the previous landing would fire in the middle of
     * this ramp and snap the gate to the *old* target — a reopened strip would
     * ramp up, snap silent at the stale landing, and stay there until this
     * call's own landing released it some 48 ms later. Dropping the future
     * events and pinning the gate to where it actually is makes the new ramp
     * start from the truth.
     */
    public setNativeCarried(carried: boolean): void {
        this.strip.nativeCarried = carried;
        const now = this._host.context.currentTime;
        const carrierTarget = carried || this.strip.directOutputMuted ? 0 : 1;
        const sendTarget = carried ? 0 : 1;
        rampAudioGate(this.strip.carrierGate.gain, carrierTarget, now);
        rampAudioGate(this.strip.preFaderSendGate.gain, sendTarget, now);
        rampAudioGate(this.strip.postFaderSendGate.gain, sendTarget, now);
    }

    public getAnalyserFallbackMeter(): AnalyserFallbackMeter | null {
        return this._analyserFallbackMeter;
    }

    public rebuildChain(): void {
        const s = this.strip;
        this.disconnectChainNodes();

        let prevs: AudioNode[] = [s.gainNode];
        for (const dn of s.deviceNodes) {
            if (dn.bypassed) {
                continue;
            }
            if (!dn.isGenerator && dn.inputNode.numberOfInputs > 0) {
                // Effect: all previous outputs connect to this input
                for (const p of prevs) {
                    p.connect(dn.inputNode);
                }
                prevs = [dn.outputNode];
            } else {
                // Generator (Instrument): adds its output to the signal path
                prevs.push(dn.outputNode);
            }
        }

        // Connect all final outputs to the preFaderTap
        for (const p of prevs) {
            p.connect(s.preFaderTap);
        }
        s.preFaderTap.connect(s.faderNode);
        // The teardown above cleared every preFaderTap edge, and the pre-fader
        // send gate hangs off it rather than off a node the rebuild rewires.
        s.preFaderTap.connect(s.preFaderSendGate);
        s.faderNode.connect(s.vcaGainNode);
        s.vcaGainNode.connect(s.postFaderGain);
        s.postFaderGain.connect(s.panNode);
        s.panNode.connect(s.panLawGain);
        if (s.meterNode) {
            s.panLawGain.connect(s.meterNode);
            s.meterNode.connect(s.analyserNode);
        } else {
            s.panLawGain.connect(s.analyserNode);
            // The fallback meter taps the same pan-compensated output the meter
            // worklet would scan; the sweep above cleared every panLawGain edge,
            // so the splitter tap is re-laid beside the analyser edge.
            const fallbackMeter = this._analyserFallbackMeter;
            if (fallbackMeter) {
                s.panLawGain.connect(fallbackMeter.splitter);
            }
        }

        this._host.routeOutput();
        if (this._host.reconnectRoutingForTrack) {
            this._host.reconnectRoutingForTrack(this._host.trackId);
        } else {
            this.reconnectSends();
        }
    }

    private disconnectChainNodes(): void {
        const s = this.strip;
        s.preFaderTap.disconnect();
        s.gainNode.disconnect();
        s.faderNode.disconnect();
        s.vcaGainNode.disconnect();
        s.postFaderGain.disconnect();
        s.panNode.disconnect();
        s.panLawGain.disconnect();
        s.meterNode?.disconnect();

        for (const dn of s.deviceNodes) {
            try {
                dn.outputNode.disconnect();
            } catch (error) {
                void error;
                /* ok */
            }
        }
    }

    private reconnectSends(): void {
        const sends = this._host.getSendsForTrack(this._host.trackId);
        for (const send of sends) {
            const tap = send.preFader ? this.strip.preFaderSendGate : this.strip.postFaderSendGate;
            try {
                send.sourceNode.disconnect(send.gainNode);
            } catch (error) {
                void error;
                /* source edge already disconnected during chain teardown */
            }
            try {
                send.gainNode.disconnect();
            } catch (error) {
                void error;
                /* already disconnected */
            }
            tap.connect(send.gainNode);
            send.sourceNode = tap;

            const busGain = this._host.getBusGainNode(send.busId);
            if (busGain) {
                send.gainNode.connect(busGain);
            }
        }
    }

    public retireForDispose(): TrackChannelStripDisposeEffects {
        const meter = this.strip.meterNode;
        const fallbackMeter = this._analyserFallbackMeter;
        this._analyserFallbackMeter = null;

        const meterEffects: Array<() => void> = [];
        if (meter) {
            meterEffects.push(
                () => meter.port.postMessage({ type: 'shutdown' }),
                () => meter.port.close(),
                () => meter.disconnect()
            );
        }

        const fallbackMeterEffects: Array<() => void> = [];
        if (fallbackMeter) {
            fallbackMeterEffects.push(
                () => fallbackMeter.splitter.disconnect(),
                ...fallbackMeter.analysers.map((analyser) => () => analyser.disconnect())
            );
        }

        return {
            nodeDisconnects: [
                () => this.strip.preFaderTap.disconnect(),
                () => this.strip.gainNode.disconnect(),
                () => this.strip.faderNode.disconnect(),
                () => this.strip.vcaGainNode.disconnect(),
                () => this.strip.postFaderGain.disconnect(),
                () => this.strip.panNode.disconnect(),
                () => this.strip.panLawGain.disconnect(),
                () => this.strip.analyserNode.disconnect(),
            ],
            gateDisconnects: [
                () => this.strip.carrierGate.disconnect(),
                () => this.strip.postFaderSendGate.disconnect(),
                () => this.strip.preFaderSendGate.disconnect(),
            ],
            meterEffects,
            fallbackMeterEffects,
        };
    }
}

function createStripNodes(context: AudioContext, panLawDb: PanLawDb): StripNodes {
    const preFaderTap = context.createGain();
    preFaderTap.gain.value = 1;

    const gainNode = context.createGain();
    gainNode.gain.value = 1;

    const faderNode = context.createGain();
    faderNode.gain.value = 0.8;

    const vcaGainNode = context.createGain();
    vcaGainNode.gain.value = 1;

    const postFaderGain = context.createGain();
    postFaderGain.gain.value = 1;
    configureDualMonoPannerInput(postFaderGain);

    const panNode = context.createStereoPanner();
    panNode.pan.value = 0;

    const panLawGain = context.createGain();
    panLawGain.gain.value = panLawCompensationGain(0, panLawDb);

    const analyserNode = context.createAnalyser();
    analyserNode.fftSize = 256;
    analyserNode.smoothingTimeConstant = 0.8;

    const carrierGate = context.createGain();
    carrierGate.gain.value = 1;

    const postFaderSendGate = context.createGain();
    postFaderSendGate.gain.value = 1;

    const preFaderSendGate = context.createGain();
    preFaderSendGate.gain.value = 1;

    let meterNode: AudioWorkletNode | null = null;
    let meterBuffer: Float32Array;
    let fallbackMeter: AnalyserFallbackMeter | null = null;

    if (hasSharedArrayBuffer()) {
        // 4-byte SAB = one Float32: a single combined-peak meter. The
        // metering-processor scans every input channel into this one slot
        // (no `channels` field — that misleadingly implied per-channel peaks
        // the 1-float buffer cannot hold). getPeakLevel reads-and-resets it.
        const meterSab = new SharedArrayBuffer(4);
        meterNode = new AudioWorkletNode(context, 'metering-processor');
        meterNode.port.postMessage({ type: 'init', sab: meterSab });
        meterBuffer = new Float32Array(meterSab);
    } else {
        meterBuffer = new Float32Array(1);
        fallbackMeter = createAnalyserFallbackMeter(context, panLawGain);
    }

    return {
        preFaderTap,
        gainNode,
        faderNode,
        vcaGainNode,
        postFaderGain,
        panNode,
        panLawGain,
        analyserNode,
        carrierGate,
        postFaderSendGate,
        preFaderSendGate,
        meterNode,
        meterBuffer,
        fallbackMeter,
    };
}

function wireInitialStrip(nodes: StripNodes): void {
    const { gainNode, preFaderTap, faderNode, preFaderSendGate, vcaGainNode, postFaderGain, panNode, panLawGain } =
        nodes;
    const { meterNode, analyserNode, carrierGate, postFaderSendGate } = nodes;

    gainNode.connect(preFaderTap);
    preFaderTap.connect(faderNode);
    preFaderTap.connect(preFaderSendGate);
    faderNode.connect(vcaGainNode);
    vcaGainNode.connect(postFaderGain);
    postFaderGain.connect(panNode);
    panNode.connect(panLawGain);
    if (meterNode) {
        panLawGain.connect(meterNode);
        meterNode.connect(analyserNode);
    } else {
        panLawGain.connect(analyserNode);
    }
    analyserNode.connect(carrierGate);
    analyserNode.connect(postFaderSendGate);
}

function buildTrackChannelStrip(
    trackId: string,
    context: AudioContext,
    panLawDb: PanLawDb
): { strip: TrackChannelStrip; fallbackMeter: AnalyserFallbackMeter | null } {
    const nodes = createStripNodes(context, panLawDb);
    wireInitialStrip(nodes);
    return {
        strip: {
            trackId,
            preFaderTap: nodes.preFaderTap,
            gainNode: nodes.gainNode,
            faderNode: nodes.faderNode,
            vcaGainNode: nodes.vcaGainNode,
            postFaderGain: nodes.postFaderGain,
            panNode: nodes.panNode,
            panLawGain: nodes.panLawGain,
            meterNode: nodes.meterNode,
            analyserNode: nodes.analyserNode,
            carrierGate: nodes.carrierGate,
            postFaderSendGate: nodes.postFaderSendGate,
            preFaderSendGate: nodes.preFaderSendGate,
            muted: false,
            nativeCarried: false,
            directOutputMuted: false,
            soloGated: false,
            soloed: false,
            deviceNodes: [],
            midiFxNodes: [],
            meterBuffer: nodes.meterBuffer,
        },
        fallbackMeter: nodes.fallbackMeter,
    };
}
