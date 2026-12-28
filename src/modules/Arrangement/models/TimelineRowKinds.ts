import { type TrackKind } from './Track';

/** The master and a VCA are never drawn as a row of the arrangement. */
export function hasTimelineRow(kind: TrackKind): boolean {
    return kind !== 'master' && kind !== 'vca';
}
