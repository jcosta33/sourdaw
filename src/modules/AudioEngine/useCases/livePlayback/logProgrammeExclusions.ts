import { logger } from '#/infra/logger/appLogger';

import { type LiveGraphProgrammeExclusion } from './projectLiveGraphProgramme';

/**
 * Say out loud what the programme could not carry.
 *
 * The producer drops such material so that one clip cannot refuse the whole
 * batch, but a drop nobody states is a track that plays a bar short with no
 * account of why.
 */
export function logProgrammeExclusions(exclusions: readonly LiveGraphProgrammeExclusion[]): void {
    for (const exclusion of exclusions) {
        logger.warn(
            `[AudioEngine] live programme excluded ${exclusion.subjectId} on strip ` +
                `${exclusion.stripId}: ${exclusion.reason}`
        );
    }
}
