import {
    clampFaderGain,
    configureDualMonoPannerInput,
    DEFAULT_PAN_LAW_DB,
    panLawCompensationGain,
    toStereoPan,
    type PanLawDb,
} from '#/utils/audioLevelLaw';

import { type Device } from '../../models/TrackViewTypes';
import { buildDeviceChain, type BuildDeviceChainContext } from '../buildDeviceChain';
import { panLawState } from '../engineAccess/panLawState';

import { type OfflineTrackStrip } from './types';

type CreateOfflineTrackStripTrackInput = {
    /** The track this strip is built for; it names the strip it produces. */
    id: string;
    /**
     * Names the track in every device-failure message and degraded-device
     * warning the chain build emits. It travels on the track rather than in the
     * options because it describes the track: as an option every production
     * caller simply omitted it, and every message read `Track "unknown track"`.
     */
    name: string;
    gain: number;
    muted: boolean;
    pan: number;
    devices: Device[];
};

type CreateOfflineTrackStripOptions = Pick<
    BuildDeviceChainContext,
    'instruments' | 'loadedExternalInstanceIds' | 'refuseFailedFaustDevices' | 'deviceLatencyMs'
> & {
    /**
     * Stem exports pass false: stems of muted tracks must carry the track's
     * content for "later use in a DAW" (exportStems documents this intent).
     * The mixdown path keeps the default — baking mute into the strip there
     * would leak muted-track audio otherwise (PR #616 review).
     */
    honorMuted?: boolean;
    /**
     * The track's post-fader VCA multiplier (`1` when the track belongs to no
     * VCA). Applied on a dedicated `vcaGainNode` wired in series after
     * `faderNode` and before `postFaderGain`, leaving `faderNode` at the
     * track's own clamped base gain and pre-fader sends invariant.
     */
    vcaMultiplier?: number;
    /** The export's user-visible warning channel, for degraded devices. */
    onWarning?: (message: string) => void;
    /**
     * Whether this strip's audio can reach the rendered file. The mixdown
     * builds a strip for every non-disabled track to keep the routing graph
     * faithful, but schedules only the audible tracks and the pre-fader cue
     * feeders; an unrenderable device on an unscheduled strip cannot make the
     * file differ from the session, so it degrades instead of failing the
     * export. Defaults to true.
     */
    contributesAudio?: boolean;
    /**
     * The owning render's cancellation signal (#4440), threaded into the
     * device-chain build so instrument preparation can abort at cancellation.
     * Absent for renders that do not supply cancellation.
     */
    cancellationSignal?: AbortSignal;
    /** Project pan law in dB (`0`, `-3`, `-4.5`, `-6`); defaults to `panLawState.panLawDb`. */
    panLawDb?: PanLawDb;
    /** Bypass pan-law compensation on this strip (stays at `-3` dB unity), e.g. for `keepLive` freeze prints. */
    bypassPanLaw?: boolean;
};

export async function createOfflineTrackStrip(
    offlineCtx: OfflineAudioContext,
    track: CreateOfflineTrackStripTrackInput,
    options: CreateOfflineTrackStripOptions = {}
): Promise<OfflineTrackStrip> {
    const honorMuted = options.honorMuted ?? true;
    const vcaMultiplier = options.vcaMultiplier ?? 1;
    const effectivePanLawDb = options.bypassPanLaw ? DEFAULT_PAN_LAW_DB : (options.panLawDb ?? panLawState.panLawDb);
    const inputNode = offlineCtx.createGain();
    inputNode.gain.value = 1;

    const preFaderTap = offlineCtx.createGain();
    preFaderTap.gain.value = 1;

    const faderNode = offlineCtx.createGain();
    // FX-7: the live fader clamps to `[0, FADER_MAX_GAIN]` — the `+6 dB` of
    // headroom `TrackNode.setGain` allows, not unity. VCA gain lives in its
    // own dedicated `vcaGainNode` in series after `faderNode`, so the member's
    // base fader is never overwritten or double-clamped with VCA.
    faderNode.gain.value = clampFaderGain(track.gain);

    const vcaGainNode = offlineCtx.createGain();
    vcaGainNode.gain.value = Number.isFinite(vcaMultiplier) && vcaMultiplier >= 0 ? vcaMultiplier : 1;

    const postFaderGain = offlineCtx.createGain();
    // Mixdown bakes mute into the strip; stem exports opt out so muted
    // tracks still export their content (M-037).
    postFaderGain.gain.value = honorMuted && track.muted ? 0 : 1;
    configureDualMonoPannerInput(postFaderGain);

    const panNode = offlineCtx.createStereoPanner();
    const normalizedPan = toStereoPan(track.pan);
    panNode.pan.value = normalizedPan;

    const panLawGain = offlineCtx.createGain();
    panLawGain.gain.value = panLawCompensationGain(normalizedPan, effectivePanLawDb);

    const outputNode = offlineCtx.createGain();
    outputNode.gain.value = 1;

    preFaderTap.connect(faderNode);
    faderNode.connect(vcaGainNode);
    vcaGainNode.connect(postFaderGain);
    postFaderGain.connect(panNode);
    panNode.connect(panLawGain);
    panLawGain.connect(outputNode);

    const deviceEntries = await buildDeviceChain(offlineCtx, track.devices, inputNode, preFaderTap, {
        trackName: track.name,
        instruments: options.instruments,
        loadedExternalInstanceIds: options.loadedExternalInstanceIds,
        onWarning: options.onWarning,
        contributesAudio: options.contributesAudio,
        cancellationSignal: options.cancellationSignal,
        refuseFailedFaustDevices: options.refuseFailedFaustDevices,
        deviceLatencyMs: options.deviceLatencyMs,
    });

    return {
        trackId: track.id,
        inputNode,
        preFaderTap,
        faderNode,
        vcaGainNode,
        postFaderGain,
        panNode,
        panLawGain,
        outputNode,
        deviceEntries,
    };
}
