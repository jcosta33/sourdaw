import { type Pattern } from './ToasterKit';

/** How many steps a track runs before it loops: its own length, else the pattern's. */
export function getTrackStepCount(track: Pattern['tracks'][number], totalSteps: number): number {
    return track.stepsOverride ?? totalSteps;
}
