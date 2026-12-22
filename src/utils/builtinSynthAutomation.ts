import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from './automationDeviceTarget';
import { resolveLinkedLane } from './automationLaneLink';

type BuiltinSynthAutomationDevice = {
    id: string;
    type: string;
    parameterValues: Record<string, number>;
    externalInstanceId?: string;
    bypassed?: boolean;
};

type BuiltinSynthAutomationClip = {
    id: string;
    startBeat: number;
    endBeat: number;
};

type BuiltinSynthAutomationLane = {
    id: string;
    trackId: string;
    parameterId: string;
    enabled: boolean;
    clipId?: string;
    linkedLaneId?: string;
    linkScale?: number;
    points: readonly { beat: number }[];
};

type ProjectBuiltinSynthAutomationInput<Device extends BuiltinSynthAutomationDevice> = {
    trackId: string;
    automationMode: string;
    devices: readonly Device[];
    synthDeviceId: string;
    clips: readonly BuiltinSynthAutomationClip[];
    lanes: readonly BuiltinSynthAutomationLane[];
    evaluateAutomationValue: (laneId: string, beat: number) => number | null;
    acceptsParameter: (device: Device, parameterId: string) => boolean;
    clampValue: (parameterId: string, value: number) => number;
    isAutomationRecording?: (trackId: string, parameterId: string) => boolean;
    baseValue: (parameterId: string) => number;
};

export type BuiltinSynthAutomation = {
    /**
     * The parameters some lane drives during a note spanning these beats. A lane
     * with no source points drives none; a clip lane drives only a note that
     * strictly overlaps its clip.
     */
    parametersDrivenDuring: (startBeat: number, endBeat: number) => ReadonlySet<string>;
    /** `heldValue` is what a sounding voice read last, for a beat ahead of every clip lane of the parameter. */
    valueAtBeat: (parameterId: string, beat: number, heldValue?: number) => number;
};

/** `gain`, `pan` and `send:*` address the track strip, never a device on it. */
function isTrackParameter(parameterId: string): boolean {
    return parameterId === 'gain' || parameterId === 'pan' || parameterId.startsWith('send:');
}

type CurveSpan = 'empty' | 'single-beat' | 'material';

function resolveCurveSpan(
    lane: BuiltinSynthAutomationLane,
    laneById: ReadonlyMap<string, BuiltinSynthAutomationLane>
): CurveSpan {
    const link = resolveLinkedLane(lane.id, (id) => laneById.get(id));
    const points = link ? (laneById.get(link.sourceLaneId)?.points ?? []) : [];
    const first = points[0];
    if (!first) {
        return 'empty';
    }
    return points.some((point) => point.beat !== first.beat) ? 'material' : 'single-beat';
}

/** A track lane covering no span stands down for a track lane with material, as it does live and on export. */
function dropZeroSpanDuplicates(
    lanes: BuiltinSynthAutomationLane[],
    laneById: ReadonlyMap<string, BuiltinSynthAutomationLane>
): BuiltinSynthAutomationLane[] {
    const hasMaterial = lanes.some(
        (lane) => lane.clipId === undefined && resolveCurveSpan(lane, laneById) === 'material'
    );
    if (!hasMaterial) {
        return lanes;
    }
    return lanes.filter((lane) => lane.clipId !== undefined || resolveCurveSpan(lane, laneById) !== 'single-beat');
}

/**
 * The automation driving one built-in synth, as the live apply path decides it
 * for a device parameter, without its slew. Null when no lane targets the synth,
 * or the synth is bypassed.
 */
export function projectBuiltinSynthAutomation<Device extends BuiltinSynthAutomationDevice>({
    trackId,
    automationMode,
    devices,
    synthDeviceId,
    clips,
    lanes,
    evaluateAutomationValue,
    acceptsParameter,
    clampValue,
    isAutomationRecording,
    baseValue,
}: ProjectBuiltinSynthAutomationInput<Device>): BuiltinSynthAutomation | null {
    const synthBypassed = devices.some((device) => device.id === synthDeviceId && device.bypassed);
    if (automationMode === 'off' || synthBypassed) {
        return null;
    }

    const lanesByParameter = new Map<string, BuiltinSynthAutomationLane[]>();
    for (const lane of lanes) {
        const holdsNothing = lane.points.length === 0 && !lane.linkedLaneId;
        if (lane.trackId !== trackId || lane.enabled === false || holdsNothing || isTrackParameter(lane.parameterId)) {
            continue;
        }
        const deviceIndex = resolveDeviceAutomationTargetIndex(lane.parameterId, devices, acceptsParameter);
        const parameterId = getDeviceAutomationParameterId(lane.parameterId);
        if (deviceIndex < 0 || devices[deviceIndex]?.id !== synthDeviceId || !parameterId) {
            continue;
        }
        const parameterLanes = lanesByParameter.get(parameterId);
        if (parameterLanes) {
            parameterLanes.push(lane);
        } else {
            lanesByParameter.set(parameterId, [lane]);
        }
    }
    if (lanesByParameter.size === 0) {
        return null;
    }

    const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
    for (const [parameterId, parameterLanes] of lanesByParameter) {
        lanesByParameter.set(parameterId, dropZeroSpanDuplicates(parameterLanes, laneById));
    }

    function readLane(lane: BuiltinSynthAutomationLane, parameterId: string, beat: number): number | null {
        if (isAutomationRecording?.(lane.trackId, lane.parameterId)) {
            return null;
        }
        const raw = evaluateAutomationValue(lane.id, beat);
        if (raw === null || !Number.isFinite(raw)) {
            return null;
        }
        const clamped = clampValue(parameterId, raw);
        return Number.isFinite(clamped) ? clamped : null;
    }

    /**
     * A lane of a clip covering the beat, else a track lane, else what the last clip to end left, as a
     * clip lane's value stays on any other device; the stored value before any of them. A sounding voice
     * that a loop wrap has taken back ahead of a clip lane keeps `heldValue` instead of the stored value.
     */
    function valueAtBeat(parameterId: string, beat: number, heldValue?: number): number {
        let coveringValue: number | null = null;
        let trackValue: number | null = null;
        let ended: { endBeat: number; value: number } | null = null;
        let clipLaneAhead = false;
        for (const lane of lanesByParameter.get(parameterId) ?? []) {
            if (lane.clipId === undefined) {
                trackValue = readLane(lane, parameterId, beat) ?? trackValue;
                continue;
            }
            const clip = clips.find((candidate) => candidate.id === lane.clipId);
            if (!clip) {
                continue;
            }
            if (beat < clip.startBeat) {
                clipLaneAhead ||= readLane(lane, parameterId, clip.startBeat) !== null;
                continue;
            }
            if (beat <= clip.endBeat) {
                coveringValue = readLane(lane, parameterId, beat) ?? coveringValue;
                continue;
            }
            const value = readLane(lane, parameterId, clip.endBeat);
            if (value !== null && (ended === null || clip.endBeat >= ended.endBeat)) {
                ended = { endBeat: clip.endBeat, value };
            }
        }
        const kept = clipLaneAhead ? heldValue : undefined;
        return coveringValue ?? trackValue ?? ended?.value ?? kept ?? baseValue(parameterId);
    }

    function drivesNote(lane: BuiltinSynthAutomationLane, startBeat: number, endBeat: number): boolean {
        if (resolveCurveSpan(lane, laneById) === 'empty') {
            return false;
        }
        if (lane.clipId === undefined) {
            return true;
        }
        const clip = clips.find((candidate) => candidate.id === lane.clipId);
        return clip !== undefined && clip.startBeat < endBeat && clip.endBeat > startBeat;
    }

    function parametersDrivenDuring(startBeat: number, endBeat: number): ReadonlySet<string> {
        const driven = new Set<string>();
        for (const [parameterId, parameterLanes] of lanesByParameter) {
            if (parameterLanes.some((lane) => drivesNote(lane, startBeat, endBeat))) {
                driven.add(parameterId);
            }
        }
        return driven;
    }

    return { parametersDrivenDuring, valueAtBeat };
}
