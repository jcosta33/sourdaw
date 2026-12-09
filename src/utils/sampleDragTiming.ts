import { type Bpm, toBpm } from './sampleBpm';

export type SampleDragTiming = { mode: 'raw' } | { mode: 'sync'; sourceBpm: Bpm };

/** Older sample drags omit timing and place the original audio. */
export function parseSampleDragTiming(value: unknown): SampleDragTiming | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'object' || value === null || !('mode' in value)) {
        throw new TypeError('Sample drag timing is malformed');
    }
    if (value.mode === 'raw') {
        return { mode: 'raw' };
    }
    if (value.mode === 'sync' && 'sourceBpm' in value) {
        const sourceBpm = toBpm(value.sourceBpm);
        if (sourceBpm !== undefined) {
            return { mode: 'sync', sourceBpm };
        }
    }
    throw new TypeError('Sample drag timing is malformed');
}
