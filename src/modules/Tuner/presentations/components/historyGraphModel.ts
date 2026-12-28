import { createCompactFloatBuffer } from '#/utils/createCompactFloatBuffer';

export const HISTORY_GRAPH_WINDOW = 300;

export type HistoryObservation = { timestamp: number; active: boolean };

export type HistoryState = {
    history: Float32Array;
    position: number;
    lastBucket: number | null;
    observation: HistoryObservation | null;
};

export type HistoryBucketFill = {
    elapsed: number;
    valid: boolean;
    bridgeJitter: boolean;
    lastValue: number;
    currentCents: number;
};

export function createHistoryState(): HistoryState {
    return {
        history: createCompactFloatBuffer({ length: HISTORY_GRAPH_WINDOW }),
        position: 0,
        lastBucket: null,
        observation: null,
    };
}

export function shouldBridgeHistory(
    elapsed: number,
    current: HistoryObservation,
    observation: HistoryState['observation'],
    lastValue: number
): boolean {
    return (
        elapsed <= 4 &&
        current.active &&
        observation?.active === true &&
        current.timestamp - observation.timestamp <= 50 &&
        Number.isFinite(lastValue)
    );
}

export function readHistorySample(
    history: Float32Array,
    position: number,
    historyLength: number,
    index: number
): number {
    return history[(position - historyLength + index) % HISTORY_GRAPH_WINDOW] ?? Number.NaN;
}

export function fillHistoryBuckets(state: HistoryState, fill: HistoryBucketFill): void {
    const { elapsed, valid, bridgeJitter, lastValue, currentCents } = fill;
    for (let i = 0; i < elapsed; i += 1) {
        let value = Number.NaN;
        if (i === elapsed - 1 && valid) {
            value = currentCents;
        } else if (bridgeJitter) {
            value = lastValue;
        }
        state.history[state.position % HISTORY_GRAPH_WINDOW] = value;
        state.position++;
    }
}

export function recordHistory(
    state: HistoryState,
    timestamp: number,
    currentCents: number,
    currentActive: boolean
): void {
    // Five seconds at a fixed 60 samples per second, independent of display refresh.
    const history = state.history;
    const bucket = Math.floor(timestamp / (1000 / 60));
    const previous = state.lastBucket;
    const observation = state.observation;
    const valid = currentActive && Number.isFinite(currentCents);
    const current = { timestamp, active: valid };
    if (previous === null || bucket > previous) {
        const elapsed = previous === null ? 1 : Math.min(bucket - previous, HISTORY_GRAPH_WINDOW);
        const lastValue = history[(state.position - 1) % HISTORY_GRAPH_WINDOW] ?? Number.NaN;
        const bridgeJitter = shouldBridgeHistory(elapsed, current, observation, lastValue);
        fillHistoryBuckets(state, { elapsed, valid, bridgeJitter, lastValue, currentCents });
        state.lastBucket = bucket;
    } else if (!valid && state.position > 0) {
        history[(state.position - 1) % HISTORY_GRAPH_WINDOW] = Number.NaN;
    }
    state.observation = current;
}
