import { isZoneWithinLod, type SampleLodConfig } from './helpers';
import { isTransitionPlayable } from './isTransitionPlayable';

import type { LevainBankSummary } from '../../models/LevainBankSummary';
import type { SampleManifest } from './sampleManifest';

/**
 * The note-on recordings a load of this manifest keeps, at the first microphone position that has any. Release
 * recordings are left out: no key is pressed to hear one.
 */
export function summarizeManifestBank(manifest: SampleManifest, lod: SampleLodConfig): LevainBankSummary {
    const noteOns = manifest.articulations.flatMap((articulation) =>
        articulation.zones
            .filter((zone) => !zone.isRelease && isZoneWithinLod(zone, lod))
            .map((zone) => ({ articulationId: articulation.id, zone }))
    );
    const firstMic = Math.min(...noteOns.map(({ zone }) => zone.micId));
    const recordings = noteOns
        .filter(({ zone }) => zone.micId === firstMic)
        .map(({ articulationId, zone }) => ({
            articulationId,
            rootNote: zone.rootNote,
            loKey: zone.loKey,
            hiKey: zone.hiKey,
            loVel: zone.loVel,
            hiVel: zone.hiVel,
            take: zone.rrPos,
        }));

    const playableMicIds = new Set(noteOns.map(({ zone }) => zone.micId));
    const recordedSlurs = manifest.legatoTransitions.some((transition) =>
        isTransitionPlayable(transition, playableMicIds)
    );

    return { instrumentId: manifest.instrumentId, recordings, recordedSlurs };
}
