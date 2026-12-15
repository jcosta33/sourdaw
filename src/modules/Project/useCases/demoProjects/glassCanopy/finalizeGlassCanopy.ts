import { getTrackStoreState, setDeviceState, setTrackState } from '#/modules/Arrangement/useCases';

import { addMarkers } from '../../projectTemplates/templateHelpers/addMarkers';
import { addSections } from '../../projectTemplates/templateHelpers/addSections';
import { createVca } from '../../projectTemplates/templateHelpers/createVca';
import { finalizeTemplate } from '../../projectTemplates/templateHelpers/finalizeTemplate';
import { setChordProgression } from '../../projectTemplates/templateHelpers/setChordProgression';
import { setGroove } from '../../projectTemplates/templateHelpers/setGroove';
import { templateDeviceContent } from '../../projectTemplates/templateHelpers/templateDeviceContent';

import { HARMONY, SECTION, TOTAL_BEATS } from './glassCanopyConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { GlassCanopyTracks } from './createGlassCanopyTracks';

function addArrangementStructure(): void {
    addSections([
        {
            startBeat: SECTION.firstLight,
            endBeat: SECTION.wovenBranches,
            name: 'First Light',
            color: 'oklch(0.5 0.08 210)',
        },
        {
            startBeat: SECTION.wovenBranches,
            endBeat: SECTION.openSky,
            name: 'Woven Branches',
            color: 'oklch(0.58 0.1 155)',
        },
        { startBeat: SECTION.openSky, endBeat: SECTION.sunlitCanopy, name: 'Open Sky', color: 'oklch(0.65 0.09 230)' },
        {
            startBeat: SECTION.sunlitCanopy,
            endBeat: SECTION.afterglow,
            name: 'Sunlit Canopy',
            color: 'oklch(0.7 0.13 80)',
        },
        { startBeat: SECTION.afterglow, endBeat: SECTION.end, name: 'Afterglow', color: 'oklch(0.5 0.07 290)' },
    ]);
    addMarkers([
        { beat: SECTION.firstLight, name: 'First Light' },
        { beat: SECTION.wovenBranches, name: 'Woven Branches' },
        { beat: SECTION.openSky, name: 'Open Sky' },
        { beat: SECTION.sunlitCanopy, name: 'Sunlit Canopy' },
        { beat: SECTION.fullOrchestra, name: 'Full Orchestra' },
        { beat: SECTION.afterglow, name: 'Afterglow' },
        { beat: SECTION.finalTheme, name: 'Final Theme' },
    ]);
}

function setMusicalTiming(): void {
    setChordProgression({
        chords: HARMONY.map(({ root, quality }) => ({ root, quality, duration: 4 })),
        repeatUntilBeat: TOTAL_BEATS,
    });
    setGroove({
        id: 'glass-canopy-breath',
        name: 'Canopy Breath',
        offsets: [0, 0.012, -0.006, 0.018],
        resolution: 0.25,
        intensity: 0.16,
    });
}

function seedLevainStates(tracks: GlassCanopyTracks): Track[] {
    const selectedTrackId = tracks.levainParts[0]?.track.id ?? null;
    setTrackState({ tracks: tracks.orderedTracks, selectedTrackId });
    const content = templateDeviceContent.read('createGlassCanopyDemo');
    for (const { track, instrumentId } of tracks.levainParts) {
        const device = track.devices[0];
        if (device === undefined) {
            throw new Error(`The "${track.name}" section has no device to carry its Levain state.`);
        }
        if (!setDeviceState({ deviceId: device.id, state: content.stringSectionState(instrumentId) })) {
            throw new Error(`The "${track.name}" section is missing from the committed track state.`);
        }
    }
    const committedTracks = getTrackStoreState()?.tracks;
    if (committedTracks === undefined) {
        throw new Error('The Glass Canopy tracks were not committed.');
    }
    return committedTracks;
}

export async function finalizeGlassCanopy(tracks: GlassCanopyTracks): Promise<void> {
    addArrangementStructure();
    setMusicalTiming();
    const committedTracks = seedLevainStates(tracks);
    const playableGroups = [
        tracks.levainParts.map(({ track }) => track),
        tracks.winds,
        tracks.brass,
        tracks.colors,
        tracks.percussion,
        [tracks.atmosphere],
    ];
    const names = ['Strings VCA', 'Winds VCA', 'Brass VCA', 'Colors VCA', 'Percussion VCA', 'Atmosphere VCA'];
    const vcaGroups = playableGroups.map((members, index) =>
        createVca({ name: names[index] ?? 'Orchestra VCA', members })
    );
    await finalizeTemplate({
        tracks: committedTracks,
        selectTrackId: tracks.levainParts[0]?.track.id ?? null,
        vcaGroups,
    });
}
