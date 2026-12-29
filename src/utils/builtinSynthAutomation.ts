import { automationCurveCoversNoSpan } from './automationCurveCoversNoSpan';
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
    modulators?: readonly {
        targetTrackId: string;
        deviceId: string;
        parameterId: string;
        paramMin: number;
        paramMax: number;
        canModulate: boolean;
        deltaAtBeat: (beat: number) => number;
    }[];
};

export type BuiltinSynthAutomation = {
    /**
     * The parameters some lane drives during a note spanning these beats. A lane
     * with no source points drives none; a clip lane drives only a note that
     * strictly overlaps its clip.
     */
    parametersDrivenDuring: (startBeat: number, endBeat: number) => ReadonlySet<string>;
    parametersForNote: (
        startBeat: number,
        endBeat: number
    ) => { laneParams: ReadonlySet<string>; followedParams: ReadonlySet<string> };
    modulatedValueAtBeat: (parameterId: string, beat: number, base: number) => number;
    valueAtBeat: (parameterId: string, beat: number) => number;
    /** `held` is what a sounding voice read last, kept while the clip lane that supplied it still lies ahead. */
    readAtBeat: (
        parameterId: string,
        beat: number,
        held?: BuiltinSynthAutomationReading,
        eligibleLaneIds?: ReadonlySet<string>
    ) => BuiltinSynthAutomationReading;
    currentLaneAtBeat: (
        parameterId: string,
        beat: number,
        eligibleLaneIds: ReadonlySet<string>
    ) => BuiltinSynthAutomationReading | null;
};

/** A parameter's value, and the clip lane that supplied it when one did. */
type BuiltinSynthAutomationReading = { value: number; clipLaneId?: string };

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
    if (points.length === 0) {
        return 'empty';
    }
    return automationCurveCoversNoSpan(points) ? 'single-beat' : 'material';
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

/** A lane of this track that can drive a device: enabled, with points of its own or a link's. */
function isTrackDeviceLane(lane: BuiltinSynthAutomationLane, trackId: string): boolean {
    const holdsNothing = lane.points.length === 0 && !lane.linkedLaneId;
    return lane.trackId === trackId && lane.enabled !== false && !holdsNothing && !isTrackParameter(lane.parameterId);
}

type GroupSynthLanesInput<Device extends BuiltinSynthAutomationDevice> = Pick<
    ProjectBuiltinSynthAutomationInput<Device>,
    'trackId' | 'devices' | 'synthDeviceId' | 'lanes' | 'acceptsParameter'
> & { laneById: ReadonlyMap<string, BuiltinSynthAutomationLane> };

/** The lanes driving the synth, by the parameter each one drives. */
function groupSynthLanesByParameter<Device extends BuiltinSynthAutomationDevice>({
    trackId,
    devices,
    synthDeviceId,
    lanes,
    acceptsParameter,
    laneById,
}: GroupSynthLanesInput<Device>): ReadonlyMap<string, BuiltinSynthAutomationLane[]> {
    const lanesByParameter = new Map<string, BuiltinSynthAutomationLane[]>();
    for (const lane of lanes) {
        if (!isTrackDeviceLane(lane, trackId)) {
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
    for (const [parameterId, parameterLanes] of lanesByParameter) {
        lanesByParameter.set(parameterId, dropZeroSpanDuplicates(parameterLanes, laneById));
    }
    return lanesByParameter;
}

/** What one parameter's lanes leave at a beat, gathered lane by lane. */
type LaneStandings = {
    covering: BuiltinSynthAutomationReading | null;
    trackValue: number | null;
    ended: { endBeat: number; reading: BuiltinSynthAutomationReading } | null;
    heldLaneAhead: boolean;
};

type ReadLaneAtBeat = (lane: BuiltinSynthAutomationLane, beat: number) => number | null;

type StandClipLaneInput = {
    standings: LaneStandings;
    lane: BuiltinSynthAutomationLane;
    clip: BuiltinSynthAutomationClip;
    beat: number;
    held: BuiltinSynthAutomationReading | undefined;
    readLane: ReadLaneAtBeat;
};

function standClipLane({ standings, lane, clip, beat, held, readLane }: StandClipLaneInput): void {
    if (beat < clip.startBeat) {
        standings.heldLaneAhead ||= lane.id === held?.clipLaneId && readLane(lane, clip.startBeat) !== null;
        return;
    }
    if (beat <= clip.endBeat) {
        const value = readLane(lane, beat);
        if (value !== null) {
            standings.covering = { value, clipLaneId: lane.id };
        }
        return;
    }
    const value = readLane(lane, clip.endBeat);
    if (value !== null && (standings.ended === null || clip.endBeat >= standings.ended.endBeat)) {
        standings.ended = { endBeat: clip.endBeat, reading: { value, clipLaneId: lane.id } };
    }
}

type ReadParameterLanesInput = {
    lanes: readonly BuiltinSynthAutomationLane[];
    clips: readonly BuiltinSynthAutomationClip[];
    beat: number;
    held: BuiltinSynthAutomationReading | undefined;
    readLane: ReadLaneAtBeat;
    storedValue: () => number;
    eligibleLaneIds?: ReadonlySet<string>;
    currentOnly?: boolean;
};

/**
 * A lane of a clip covering the beat, else a track lane, else what the last clip to end left, as a
 * clip lane's value stays on any other device; the stored value before any of them. A sounding voice
 * that a loop wrap has taken back ahead of the clip lane it last read keeps `held` instead of the
 * stored value.
 */
function collectLaneStandings({
    lanes,
    clips,
    beat,
    held,
    readLane,
    eligibleLaneIds,
    currentOnly,
}: Omit<ReadParameterLanesInput, 'storedValue'>): LaneStandings {
    const standings: LaneStandings = { covering: null, trackValue: null, ended: null, heldLaneAhead: false };
    for (const lane of lanes) {
        if (eligibleLaneIds && !eligibleLaneIds.has(lane.id)) {
            continue;
        }
        if (lane.clipId === undefined) {
            standings.trackValue = readLane(lane, beat) ?? standings.trackValue;
            continue;
        }
        const clip = clips.find((candidate) => candidate.id === lane.clipId);
        if (!clip || (currentOnly && (beat < clip.startBeat || beat >= clip.endBeat))) {
            continue;
        }
        standClipLane({ standings, lane, clip, beat, held, readLane });
    }
    return standings;
}

function readParameterLanes(input: ReadParameterLanesInput): BuiltinSynthAutomationReading {
    const { covering, trackValue, ended, heldLaneAhead } = collectLaneStandings(input);
    if (covering) {
        return covering;
    }
    if (trackValue !== null) {
        return { value: trackValue };
    }
    if (ended) {
        return ended.reading;
    }
    return heldLaneAhead && input.held ? input.held : { value: input.storedValue() };
}

function createSynthLaneReader({
    isAutomationRecording,
    evaluateAutomationValue,
    clampValue,
}: Pick<
    ProjectBuiltinSynthAutomationInput<BuiltinSynthAutomationDevice>,
    'isAutomationRecording' | 'evaluateAutomationValue' | 'clampValue'
>) {
    return (lane: BuiltinSynthAutomationLane, parameterId: string, beat: number): number | null => {
        if (isAutomationRecording?.(lane.trackId, lane.parameterId)) {
            return null;
        }
        const raw = evaluateAutomationValue(lane.id, beat);
        if (raw === null || !Number.isFinite(raw)) {
            return null;
        }
        const clamped = clampValue(parameterId, raw);
        return Number.isFinite(clamped) ? clamped : null;
    };
}

function createCurrentLaneReader({
    lanesByParameter,
    clips,
    readLane,
}: {
    lanesByParameter: ReadonlyMap<string, BuiltinSynthAutomationLane[]>;
    clips: readonly BuiltinSynthAutomationClip[];
    readLane: ReturnType<typeof createSynthLaneReader>;
}) {
    return (
        parameterId: string,
        beat: number,
        eligibleLaneIds: ReadonlySet<string>
    ): BuiltinSynthAutomationReading | null => {
        const lanes = lanesByParameter.get(parameterId);
        if (!lanes || eligibleLaneIds.size === 0) {
            return null;
        }
        const { covering, trackValue } = collectLaneStandings({
            lanes,
            clips,
            beat,
            held: undefined,
            readLane: (lane, at) => readLane(lane, parameterId, at),
            eligibleLaneIds,
            currentOnly: true,
        });
        if (covering) {
            return covering;
        }
        return trackValue === null ? null : { value: trackValue };
    };
}

type SynthModulatorPlan = NonNullable<
    ProjectBuiltinSynthAutomationInput<BuiltinSynthAutomationDevice>['modulators']
>[number];

function createSynthModulation({
    trackId,
    synthDeviceId,
    modulators,
}: {
    trackId: string;
    synthDeviceId: string;
    modulators: readonly SynthModulatorPlan[];
}) {
    const plansByParameter = new Map<string, SynthModulatorPlan[]>();
    for (const plan of modulators) {
        if (plan.targetTrackId !== trackId || plan.deviceId !== synthDeviceId || !plan.canModulate) {
            continue;
        }
        const existing = plansByParameter.get(plan.parameterId);
        if (existing) {
            existing.push(plan);
        } else {
            plansByParameter.set(plan.parameterId, [plan]);
        }
    }

    function modulatedValueAtBeat(parameterId: string, beat: number, base: number): number {
        const plans = plansByParameter.get(parameterId);
        const firstPlan = plans?.[0];
        if (!plans || !firstPlan) {
            return base;
        }
        let value = base;
        for (const plan of plans) {
            value += plan.deltaAtBeat(beat);
        }
        const { paramMin, paramMax } = firstPlan;
        return Math.max(paramMin, Math.min(paramMax, value));
    }

    return { plansByParameter, modulatedValueAtBeat };
}

function createLaneNoteParameters({
    lanesByParameter,
    laneById,
    clips,
}: {
    lanesByParameter: ReadonlyMap<string, BuiltinSynthAutomationLane[]>;
    laneById: ReadonlyMap<string, BuiltinSynthAutomationLane>;
    clips: readonly BuiltinSynthAutomationClip[];
}) {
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

    return (startBeat: number, endBeat: number): ReadonlySet<string> => {
        const driven = new Set<string>();
        for (const [parameterId, parameterLanes] of lanesByParameter) {
            if (parameterLanes.some((lane) => drivesNote(lane, startBeat, endBeat))) {
                driven.add(parameterId);
            }
        }
        return driven;
    };
}

/**
 * The automation driving one built-in synth, as the live apply path decides it
 * for a device parameter, without its slew. Null when no lane or mapping targets
 * the synth, or the synth is bypassed.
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
    modulators = [],
}: ProjectBuiltinSynthAutomationInput<Device>): BuiltinSynthAutomation | null {
    const synthBypassed = devices.some((device) => device.id === synthDeviceId && device.bypassed);
    if (synthBypassed) {
        return null;
    }

    const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
    const lanesByParameter = groupSynthLanesByParameter({
        trackId,
        devices,
        synthDeviceId,
        lanes: automationMode === 'off' ? [] : lanes,
        acceptsParameter,
        laneById,
    });
    const { plansByParameter, modulatedValueAtBeat } = createSynthModulation({ trackId, synthDeviceId, modulators });
    if (lanesByParameter.size === 0 && plansByParameter.size === 0) {
        return null;
    }

    const readLane = createSynthLaneReader({ isAutomationRecording, evaluateAutomationValue, clampValue });

    function readAtBeat(
        parameterId: string,
        beat: number,
        held?: BuiltinSynthAutomationReading,
        eligibleLaneIds?: ReadonlySet<string>
    ): BuiltinSynthAutomationReading {
        return readParameterLanes({
            lanes: lanesByParameter.get(parameterId) ?? [],
            eligibleLaneIds,
            clips,
            beat,
            held,
            readLane: (lane, at) => readLane(lane, parameterId, at),
            storedValue: () => baseValue(parameterId),
        });
    }

    const currentLaneAtBeat = createCurrentLaneReader({ lanesByParameter, clips, readLane });

    function valueAtBeat(parameterId: string, beat: number): number {
        return readAtBeat(parameterId, beat).value;
    }

    const laneParametersDrivenDuring = createLaneNoteParameters({ lanesByParameter, laneById, clips });

    function parametersForNote(startBeat: number, endBeat: number) {
        const laneParams = laneParametersDrivenDuring(startBeat, endBeat);
        const followedParams = new Set(laneParams);
        for (const parameterId of plansByParameter.keys()) {
            followedParams.add(parameterId);
        }
        return { laneParams, followedParams };
    }

    function parametersDrivenDuring(startBeat: number, endBeat: number): ReadonlySet<string> {
        return parametersForNote(startBeat, endBeat).followedParams;
    }

    return {
        parametersDrivenDuring,
        parametersForNote,
        modulatedValueAtBeat,
        valueAtBeat,
        readAtBeat,
        currentLaneAtBeat,
    };
}
