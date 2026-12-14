import { inject } from '#/infra/di/inject';
import { RuntimeLogger } from '#/infra/logger/runtimeLogger';
import { removeMidiFxFromStrip } from '#/modules/AudioEngine/useCases';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { updateTrack } from '../updateTrack';

export const removeMidiFx = inject({ logger: RuntimeLogger })(
    ({ logger }) =>
        function removeMidiFx(trackId: string, fxId: string): boolean {
            let removed = false;
            updateTrack(trackId, (track) => {
                if (
                    !getTrackEligibility(track.kind).removesMidiFxProjectResidue ||
                    (track.kind !== 'midi' && track.kind !== 'vca')
                ) {
                    return track;
                }
                const existing = track.midiFx ?? [];
                if (existing.some((fx) => fx.id === fxId)) {
                    removed = true;
                }
                const nextMidiFx = existing.filter((fx) => fx.id !== fxId);
                return { ...track, midiFx: nextMidiFx };
            });

            try {
                removeMidiFxFromStrip(trackId, fxId);
            } catch (error) {
                logger.warn(`Failed to remove MIDI FX from engine: ${error}`);
            }

            return removed;
        }
);
