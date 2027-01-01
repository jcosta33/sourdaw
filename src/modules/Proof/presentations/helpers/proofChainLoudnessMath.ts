export const PROOF_LOUDNESS_TARGETS = [
    { id: 'club', label: 'Club / DJ', lufs: -6 },
    { id: 'cd', label: 'CD', lufs: -9 },
    { id: 'streaming', label: 'Streaming', lufs: -14 },
    { id: 'podcast', label: 'Podcast', lufs: -16 },
    { id: 'broadcast', label: 'Broadcast', lufs: -23 },
] as const;

export const PROOF_LOUDNESS_CAPACITY = 300;
export const PROOF_LOUDNESS_SCALE_MIN = -36;
export const PROOF_LOUDNESS_PLOT_HEIGHT = 209;
export const PROOF_LOUDNESS_SCREEN_HEIGHT = 231;
export const PROOF_LOUDNESS_DEFAULT_WIDTH = 948;
export const PROOF_LOUDNESS_PLOT_LEFT = 32;
export const PROOF_LOUDNESS_RIGHT_GUTTER = 166;

export const PROOF_LOUDNESS_TICKS = [-6, -12, -18, -24, -30] as const;
export const PROOF_LOUDNESS_TIME_MARKS = [25, 20, 15, 10, 5] as const;

export type LoudnessBarPathsInput = {
    samples: readonly number[];
    targetLufs: number;
    plotLeft: number;
    plotWidth: number;
    capacity?: number;
};

export type LoudnessBarPaths = {
    body: string;
    cap: string;
    hot: string;
    hotCap: string;
};

export function lufsToPlotY(lufs: number): number {
    return (PROOF_LOUDNESS_PLOT_HEIGHT * Math.min(-PROOF_LOUDNESS_SCALE_MIN, Math.max(0, -lufs))) / 36;
}

export function hasIntegratedReading(integratedLufs: number): boolean {
    return Number.isFinite(integratedLufs) && integratedLufs > -100;
}

export function buildLoudnessBarPaths({
    samples,
    targetLufs,
    plotLeft,
    plotWidth,
    capacity = PROOF_LOUDNESS_CAPACITY,
}: LoudnessBarPathsInput): LoudnessBarPaths {
    let visible = samples;
    if (samples.length > capacity) {
        visible = samples.slice(-capacity);
    }
    const offset = capacity - visible.length;
    const step = plotWidth / capacity;
    const barWidth = Number(Math.max(1, step * 0.6).toFixed(2));
    const ty = Math.round(lufsToPlotY(targetLufs)) + 0.5;
    const line = ty - 0.5;

    let body = '';
    let cap = '';
    let hot = '';
    let hotCap = '';

    for (let index = 0; index < visible.length; index += 1) {
        const value = visible[index];
        if (value === undefined) {
            continue;
        }
        const slot = offset + index;
        const x = Number((plotLeft + slot * step + 0.5).toFixed(2));
        const top = Math.round(lufsToPlotY(value) * 2) / 2;

        if (value > targetLufs) {
            hot += `M${x} ${top}h${barWidth}V${line}h-${barWidth}z`;
            hotCap += `M${x} ${top}h${barWidth}v1.5h-${barWidth}z`;
            body += `M${x} ${line + 1}h${barWidth}V${PROOF_LOUDNESS_PLOT_HEIGHT}h-${barWidth}z`;
        } else {
            body += `M${x} ${top}h${barWidth}V${PROOF_LOUDNESS_PLOT_HEIGHT}h-${barWidth}z`;
            cap += `M${x} ${top}h${barWidth}v1.5h-${barWidth}z`;
        }
    }

    return { body, cap, hot, hotCap };
}

export function formatLoudnessValue(value: number): string {
    if (!Number.isFinite(value) || value <= -100) {
        return '−∞';
    }
    return value
        .toFixed(1)
        .replace(/^-0\.0$/, '0.0')
        .replaceAll('-', '−');
}

export function formatTargetLufsValue(value: number): string {
    if (Number.isInteger(value)) {
        const normalized = value === 0 ? 0 : value;
        return String(normalized).replaceAll('-', '−');
    }
    return formatLoudnessValue(value);
}

export function formatTargetDelta(integratedLufs: number, targetLufs: number): string {
    if (!hasIntegratedReading(integratedLufs)) {
        return '';
    }
    const over = integratedLufs - targetLufs;
    const abs = Math.abs(over).toFixed(1);
    const direction = over > 0 ? 'above' : 'below';
    return `${abs} LU ${direction} target`;
}

export function formatLoudnessRange(lra: number): string {
    if (!Number.isFinite(lra)) {
        return '0.0';
    }
    return Math.max(0, lra).toFixed(1);
}
