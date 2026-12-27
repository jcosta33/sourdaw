import { logger } from '#/infra/logger/appLogger';

import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { type LiveMidiProgrammeExclusion } from './projectLiveMidiProgramme';

/** Log MIDI exclusions once per distinct signature across arms. */
export function reportNativeLiveMidiExclusions(exclusions: readonly LiveMidiProgrammeExclusion[]): void {
    const lines = exclusions.map(
        (exclusion) => `[AudioEngine] live MIDI excluded strip ${exclusion.stripId}: ${exclusion.reason}`
    );
    const signature = lines.join('\n');
    if (signature === nativeLiveMidiWriter.reportedExclusions) {
        return;
    }
    nativeLiveMidiWriter.reportedExclusions = signature;
    for (const line of lines) {
        logger.warn(line);
    }
}
