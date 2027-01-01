import { type ProofChamberAlgorithm } from '../../models/ProofChamberState';

export const FIRST_REFLECTIONS_HEIGHT = 113;
export const FIRST_REFLECTIONS_FULL_WIDTH = 264;

const TAP_TIMES_MS = [1, 3.2, 5.1, 7.8, 11.3, 15.7, 20.4, 26.1, 33, 41.2, 52.8, 67] as const;
const AXIS_STEPS_MS = [60, 120, 200, 400, 800, 2000, 4000] as const;
const LEFT_PAD = 10;
const RIGHT_PAD = 10;
const BASELINE_Y = 88;
const TOP_Y = 12;
const DYNAMIC_RANGE_DB = 54;

export type FirstReflectionsInput = {
    width: number;
    algorithm: ProofChamberAlgorithm;
    predelay: number;
    size: number;
    earlyLateBalance: number;
    decay: number;
    mix: number;
    hasEarlyReflections: boolean;
    tailDecay1kHzSeconds: number | null;
    isFrozen: boolean;
};

export type FirstReflectionStem = {
    readonly id: number;
    readonly x: number;
    readonly topY: number;
};

export type FirstReflectionsTick = {
    readonly ms: number;
    readonly x: number;
    readonly label: string;
    readonly anchor: 'start' | 'middle' | 'end';
};

export type FirstReflectionsScene = {
    readonly width: number;
    readonly height: number;
    readonly left: number;
    readonly right: number;
    readonly baselineY: number;
    readonly maxMs: number;
    readonly dryX: number;
    readonly dryTopY: number;
    readonly showDryLabel: boolean;
    readonly dryLabelX: number;
    readonly dryLabelY: number;
    readonly reflections: readonly FirstReflectionStem[];
    readonly tailAreaPath: string;
    readonly tailTopPath: string;
    readonly ticks: readonly FirstReflectionsTick[];
    readonly ariaLabel: string;
};

function tailOnsetMs(algorithm: ProofChamberAlgorithm, predelay: number, size: number): number {
    switch (algorithm) {
        case 'plate':
            return predelay + 11.9;
        case 'spring':
            return predelay + 50 + 250 * size;
        case 'reverse':
            return 500 + 2500 * size;
        case 'fdn-8':
        case 'fdn-16':
            return predelay + 10 + 20 * size;
    }
}

function gainToY(gain: number): number {
    const db = 20 * Math.log10(Math.max(1e-6, gain));
    const normalized = Math.max(0, 1 + db / DYNAMIC_RANGE_DB);
    return BASELINE_Y - (BASELINE_Y - TOP_Y) * normalized;
}

function tailEndLevel(options: {
    tailLevel: number;
    maxMs: number;
    onsetMs: number;
    tailDecay1kHzSeconds: number | null;
    isReverse: boolean;
    isFrozen: boolean;
}): number {
    const { tailLevel, maxMs, onsetMs, tailDecay1kHzSeconds, isReverse, isFrozen } = options;
    if (
        isReverse ||
        isFrozen ||
        tailDecay1kHzSeconds === null ||
        !Number.isFinite(tailDecay1kHzSeconds) ||
        tailDecay1kHzSeconds <= 0
    ) {
        return tailLevel;
    }
    return tailLevel * 10 ** ((-3 * (maxMs - onsetMs)) / 1000 / tailDecay1kHzSeconds);
}

function formatTickLabel(ms: number, maxMs: number, index: number): string {
    const isSeconds = maxMs > 1000;
    let value = ms;
    if (isSeconds) {
        value = ms / 1000;
    }
    if (index === 4) {
        const unit = isSeconds ? 's' : 'ms';
        return `${value} ${unit}`;
    }
    return `${value}`;
}

function tickAnchor(index: number): 'start' | 'middle' | 'end' {
    if (index === 0) {
        return 'start';
    }
    if (index === 4) {
        return 'end';
    }
    return 'middle';
}

function buildReflectionStems(options: {
    input: FirstReflectionsInput;
    predelay: number;
    left: number;
    right: number;
    maxMs: number;
}): readonly FirstReflectionStem[] {
    const { input, predelay, left, right, maxMs } = options;
    if (!input.hasEarlyReflections) {
        return [];
    }
    return TAP_TIMES_MS.map((tapMs, index) => {
        const timeMs = predelay + tapMs * input.size + 0.5 + 4.5 * input.size;
        const gain = (0.7 / Math.sqrt(1 + 0.3 * index)) * (1 - input.earlyLateBalance) * input.mix;
        return {
            id: index,
            x: left + ((right - left) * timeMs) / maxMs,
            topY: gainToY(gain),
        };
    });
}

/** First reflections, dry impulse, and the onset of the tail on a common millisecond axis. */
export function computeFirstReflectionsScene(input: FirstReflectionsInput): FirstReflectionsScene {
    const isReverse = input.algorithm === 'reverse';
    const predelay = isReverse ? 0 : input.predelay;
    const onsetMs = tailOnsetMs(input.algorithm, predelay, input.size);
    const endMs = Math.max(onsetMs, predelay + 72 * input.size + 5) * 1.25;
    const maxMs = AXIS_STEPS_MS.find((step) => step >= endMs) ?? 4000;
    const left = LEFT_PAD;
    const right = Math.max(LEFT_PAD + 1, input.width - RIGHT_PAD);
    const xOf = (ms: number): number => left + ((right - left) * ms) / maxMs;

    const reflections = buildReflectionStems({ input, predelay, left, right, maxMs });

    const lateShare = input.hasEarlyReflections ? input.earlyLateBalance : 1;
    const lateWeight = 0.055 * lateShare;
    const tailFactor = isReverse ? input.decay : lateWeight;
    const tailLevel = tailFactor * input.mix;
    const endLevel = tailEndLevel({
        tailLevel,
        maxMs,
        onsetMs,
        tailDecay1kHzSeconds: input.tailDecay1kHzSeconds,
        isReverse,
        isFrozen: input.isFrozen,
    });

    const onsetX = Math.min(right, Math.max(left, xOf(onsetMs)));
    const tailStartY = gainToY(tailLevel);
    const tailEndY = gainToY(endLevel);
    const onsetText = onsetX.toFixed(1);
    const rightText = right.toFixed(1);
    const startYText = tailStartY.toFixed(1);
    const endYText = tailEndY.toFixed(1);
    const tailAreaPath = `M${onsetText} ${BASELINE_Y}V${startYText}L${rightText} ${endYText}V${BASELINE_Y}Z`;
    const tailTopPath = `M${onsetText} ${startYText}L${rightText} ${endYText}`;

    const dryX = left + 0.8;
    const dryTopY = gainToY(1 - input.mix);
    const firstEventX = reflections[0]?.x ?? onsetX;
    const showDryLabel = dryTopY < BASELINE_Y - 20 && firstEventX > 40;
    const dryLabelX = left + 8;
    const dryLabelY = dryTopY + 9;

    const ticks: FirstReflectionsTick[] = [0, 1, 2, 3, 4].map((index) => {
        const ms = (maxMs * index) / 4;
        return {
            ms,
            x: xOf(ms),
            label: formatTickLabel(ms, maxMs, index),
            anchor: tickAnchor(index),
        };
    });

    const ariaLabel = input.hasEarlyReflections
        ? 'Dry sound, twelve reflections and the start of the tail, in time'
        : 'Dry sound and the start of the tail, in time';

    return {
        width: input.width,
        height: FIRST_REFLECTIONS_HEIGHT,
        left,
        right,
        baselineY: BASELINE_Y,
        maxMs,
        dryX,
        dryTopY,
        showDryLabel,
        dryLabelX,
        dryLabelY,
        reflections,
        tailAreaPath,
        tailTopPath,
        ticks,
        ariaLabel,
    };
}
