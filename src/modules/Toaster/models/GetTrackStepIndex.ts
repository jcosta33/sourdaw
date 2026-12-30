import { getTrackStepCount } from './GetTrackStepCount';
import { type Pattern } from './ToasterKit';

/** The step a track is on at a pattern step: a track with its own length loops inside the pattern. */
export function getTrackStepIndex(
    track: Pattern['tracks'][number],
    patternStepCount: number,
    currentStep: number
): number {
    return currentStep % getTrackStepCount(track, patternStepCount);
}
