import { DEFAULT_NEW_TRACK_HEIGHT } from '#/utils/trackHeightLimits';

import { type Track } from '../../models/Track';

/** The height new tracks were created with before the current one; saved undo history still holds it. */
const EARLIER_DEFAULT_TRACK_HEIGHT = 80;

function hasDefaultFlags(track: Track, options: { soloSafe: boolean; checkPanZero: boolean }): boolean {
    return (
        track.muted === false &&
        track.soloed === false &&
        track.armed === false &&
        track.frozen === false &&
        track.collapsed === false &&
        track.hidden === false &&
        track.disabled === false &&
        track.followChordTrack === false &&
        track.soloSafe === options.soloSafe &&
        (!options.checkPanZero || track.pan === 0)
    );
}

function hasDefaultRoutingAndRefs(track: Track): boolean {
    return (
        (track.height === DEFAULT_NEW_TRACK_HEIGHT || track.height === EARLIER_DEFAULT_TRACK_HEIGHT) &&
        track.outputId === 'master' &&
        track.inputMonitoring === 'auto' &&
        track.automationMode === 'read' &&
        track.notes === '' &&
        track.groupId === null &&
        track.inputId === null &&
        track.vcaGroupId === null &&
        track.midiOutputTrackId === null &&
        track.frozenBufferId === undefined &&
        track.showVariationLanes === undefined
    );
}

function hasDefaultCollections(track: Track): boolean {
    const [onlyAlt] = track.alternatives;
    const freezeKeys = Object.keys(track.freezeState);
    return (
        track.devices.length === 0 &&
        track.sends.length === 0 &&
        track.midiFx.length === 0 &&
        freezeKeys.length === 1 &&
        track.freezeState.status === 'unfrozen' &&
        track.alternatives.length === 1 &&
        onlyAlt !== undefined &&
        onlyAlt.id === track.activeAlternativeId &&
        onlyAlt.name === 'Alternative 1' &&
        onlyAlt.clips.length === 0
    );
}

/**
 * Verifies that a track snapshot produced by `createTrack` (for `createBus` or
 * `importStemSet` guards) still carries clean creator defaults rather than forged
 * devices, sends, routing, freeze metadata, or alternative clips.
 */
export function hasCleanCreatedTrackDefaults(
    track: Track,
    options: { soloSafe: boolean; checkPanZero: boolean }
): boolean {
    return hasDefaultFlags(track, options) && hasDefaultRoutingAndRefs(track) && hasDefaultCollections(track);
}
