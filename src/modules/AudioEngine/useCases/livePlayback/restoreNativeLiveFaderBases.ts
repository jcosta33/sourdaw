import { type AudioGraphParameterTarget } from '../../models/AudioGraphBackend';

import { type LiveAutomationWriterPass, type LiveAutomationWriterTarget } from './nativeLiveAutomationWriterState';

type Projection = NonNullable<LiveAutomationWriterPass['inputs']['pending']>;

/** Restore static track-fader and vca-fader bases when an automation lane stops driving. */
export function restoreNativeLiveFaderBases(input: {
    changed: ReadonlyMap<string, AudioGraphParameterTarget>;
    fresh: LiveAutomationWriterTarget[];
    projection: Projection;
    positionSeconds: number;
}): void {
    const { changed, fresh, projection, positionSeconds } = input;
    for (const target of changed.values()) {
        if (target.kind === 'vca-fader') {
            const existing = fresh.find(
                (slot) => slot.target.kind === 'vca-fader' && slot.target.vcaId === target.vcaId
            );
            if (!existing) {
                const vca = projection.vcas?.get(target.vcaId);
                if (vca) {
                    fresh.push({
                        target,
                        writes: [{ shape: 'step', time: positionSeconds, value: vca.gain }],
                        queued: [],
                        cursor: 0,
                    });
                }
            }
            continue;
        }
        if (target.kind !== 'track-fader') {
            continue;
        }
        const { trackId } = target;
        const existing = fresh.find((slot) => slot.target.kind === 'track-fader' && slot.target.trackId === trackId);
        if (!existing) {
            const strip = projection.strips.get(trackId);
            if (strip) {
                fresh.push({
                    target,
                    writes: [{ shape: 'step', time: positionSeconds, value: strip.gain }],
                    queued: [],
                    cursor: 0,
                });
            }
        }
    }
}
