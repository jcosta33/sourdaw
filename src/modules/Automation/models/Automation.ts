/**
 * The curve vocabulary every automation surface speaks. Declared as a const
 * array so runtime consumers (curve pickers, shape generators, drag code) and
 * the {@link AutomationCurveType} union derive from one roster — the type
 * alone cannot be iterated, so a second hand-typed list is how a new curve
 * reaches the union but not the picker.
 */
export const AUTOMATION_CURVE_TYPES = [
    'linear',
    'exponential',
    'step',
    's-curve',
    'stairs',
    'smooth',
    'bezier',
] as const;

export type AutomationCurveType = (typeof AUTOMATION_CURVE_TYPES)[number];

export type AutomationPoint = {
    id?: string;
    beat: number;
    value: number;
    curve: AutomationCurveType;
    tension: number; // -1.0 to +1.0: negative = log, positive = exp, 0 = linear
    stairSteps?: number; // For 'stairs' curve: number of steps (2–32, default 4)
    cp1?: { x: number; y: number }; // Normalized (0..1) bezier control point 1
    cp2?: { x: number; y: number }; // Normalized (0..1) bezier control point 2
};

export type ClipAutomationMode = 'additive' | 'multiplicative';

export type AutomationWritePassComp = {
    editId: string;
    editPoints: AutomationPoint[];
    passes: Array<{
        id: string;
        kind: 'original' | 'recorded';
        startBeat: number;
        endBeat: number;
        points: AutomationPoint[];
    }>;
    selection: Array<{ passId: string; startBeat: number; endBeat: number }>;
};

export type AutomationObject = {
    id: string;
    laneId: string;
    startBeat: number;
    endBeat: number;
    points: AutomationPoint[];
    poolId?: string; // Shared ID for linked/pooled copies
    loopLength?: number; // If set, object content loops at this length
    /** H2: Which properties are locally overridden on this instance. */
    overrides?: Record<string, boolean>;
    name: string;
};

export type AutomationLane = {
    id: string;
    trackId: string;
    clipId?: string;
    clipAutomationMode?: ClipAutomationMode; // Only for clip-level lanes
    parameterId: string;
    parameterName: string;
    points: AutomationPoint[];
    trimPoints?: AutomationPoint[]; // Trim offset curves for non-destructive mixing rides
    objects: AutomationObject[]; // Bounded reusable automation containers
    ghostPoints?: AutomationPoint[]; // F3.2: AI-suggested or inactive take points
    writePassComp?: AutomationWritePassComp;
    visible: boolean;
    enabled: boolean;
    collapsed: boolean; // Accordion state — collapsed shows sparkline
    linkedLaneId?: string; // F3.3: ID of another lane this one follows
    linkScale?: number; // F3.3: Scaling factor for linked automation (e.g., -1 for inversion)
    minValue: number;
    maxValue: number;
    viewMinValue?: number; // Per-lane Y-axis zoom (null = use minValue)
    viewMaxValue?: number; // Per-lane Y-axis zoom (null = use maxValue)
    color?: string; // Defaults to track color if unset
};

export function createAutomationLane(
    trackId: string,
    parameterId: string,
    parameterName: string,
    minValue = 0,
    maxValue = 1,
    clipId?: string
): AutomationLane {
    // Keep the full UUID so persisted and merged lanes stay unique.
    return createAutomationLaneWithId({
        id: `auto-${crypto.randomUUID()}`,
        trackId,
        parameterId,
        parameterName,
        minValue,
        maxValue,
        clipId,
    });
}

export function createAutomationLaneWithId({
    id,
    trackId,
    parameterId,
    parameterName,
    minValue = 0,
    maxValue = 1,
    clipId,
}: {
    id: string;
    trackId: string;
    parameterId: string;
    parameterName: string;
    minValue?: number;
    maxValue?: number;
    clipId?: string;
}): AutomationLane {
    const lane: AutomationLane = {
        id,
        trackId,
        parameterId,
        parameterName,
        points: [],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue,
        maxValue,
    };
    if (clipId !== undefined) {
        lane.clipId = clipId;
    }
    return lane;
}
