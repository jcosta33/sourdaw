/**
 * Claim the native sources and the racks their signal reaches (#3568).
 * Only the sources need their Web Audio gates closed. Downstream racks can
 * still receive sources Web Audio is playing, so both bodies need controls.
 */

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { audioEngine } from '../../repositories/createWebAudioEngine';
import { setNativeCarriedTracks } from '../trackAudioControls/setNativeCarriedTracks';

import { isNativeProgrammeOutputOwned } from './isNativeProgrammeOutputOwned';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

function indexStripRoutes(topology: readonly AudioGraphCommand[]): ReadonlyMap<string, readonly string[]> {
    const routes = new Map<string, string[]>();
    for (const command of topology) {
        let destination: string;
        if (command.kind === 'add-send') {
            // An admitted send can be opened by automation while rolling.
            destination = command.busId;
        } else if (command.kind === 'set-track-output' && command.target.kind !== 'master') {
            destination = command.target.kind === 'bus' ? command.target.busId : command.target.trackId;
        } else {
            continue;
        }
        const destinations = routes.get(command.trackId);
        if (destinations) {
            destinations.push(destination);
        } else {
            routes.set(command.trackId, [destination]);
        }
    }
    return routes;
}

function downstreamStripIds(
    sourceStripIds: ReadonlySet<string>,
    routes: ReadonlyMap<string, readonly string[]>
): ReadonlySet<string> {
    const downstream = new Set<string>();
    if (sourceStripIds.size === 0) {
        return downstream;
    }

    const stripsToVisit = [...sourceStripIds];
    for (const stripId of stripsToVisit) {
        for (const destination of routes.get(stripId) ?? []) {
            if (sourceStripIds.has(destination) || downstream.has(destination)) {
                continue;
            }
            downstream.add(destination);
            stripsToVisit.push(destination);
        }
    }
    return downstream;
}

export function claimCarriedStrips(stripIds: ReadonlySet<string>, topology?: readonly AudioGraphCommand[]): void {
    if (topology) {
        nativeLiveGraphSession.stripRoutes = indexStripRoutes(topology);
    }
    if (stripIds.size > 0) {
        audioEngine.setCueNativeOwned(true);
    }
    nativeLiveGraphSession.carriedStripIds = stripIds;
    nativeLiveGraphSession.downstreamStripIds = downstreamStripIds(stripIds, nativeLiveGraphSession.stripRoutes);
    setNativeCarriedTracks(stripIds);
    queueMicrotask(() => {
        audioEngine.setCueNativeOwned(
            nativeLiveGraphSession.carriedStripIds.size > 0 || isNativeProgrammeOutputOwned()
        );
    });
}
