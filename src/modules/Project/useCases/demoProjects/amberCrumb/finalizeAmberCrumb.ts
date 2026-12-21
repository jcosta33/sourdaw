import { getTrackStoreState, setDeviceState, setTrackState } from '#/modules/Arrangement/useCases';

import { addMarkers } from '../../projectTemplates/templateHelpers/addMarkers';
import { addSections } from '../../projectTemplates/templateHelpers/addSections';
import { createVca } from '../../projectTemplates/templateHelpers/createVca';
import { finalizeTemplate } from '../../projectTemplates/templateHelpers/finalizeTemplate';
import { setChordProgression } from '../../projectTemplates/templateHelpers/setChordProgression';
import { setGroove } from '../../projectTemplates/templateHelpers/setGroove';
import { templateDeviceContent } from '../../projectTemplates/templateHelpers/templateDeviceContent';

import { harmonyAtBeat, SECTION, TOTAL_BEATS } from './amberCrumbConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { AmberCrumbTracks } from './createAmberCrumbTracks';

function addArrangementStructure(): void {
    addSections([
        {
            startBeat: SECTION.rainIntro,
            endBeat: SECTION.pocketA,
            name: 'Rain on Glass',
            color: 'oklch(0.52 0.06 230)',
        },
        {
            startBeat: SECTION.pocketA,
            endBeat: SECTION.lanternHook,
            name: 'Dusty Pocket',
            color: 'oklch(0.52 0.11 35)',
        },
        {
            startBeat: SECTION.lanternHook,
            endBeat: SECTION.tapeBreak,
            name: 'Amber Hook',
            color: 'oklch(0.64 0.12 75)',
        },
        {
            startBeat: SECTION.tapeBreak,
            endBeat: SECTION.finalPocket,
            name: 'Tape Drop',
            color: 'oklch(0.5 0.08 250)',
        },
        {
            startBeat: SECTION.finalPocket,
            endBeat: SECTION.fadeOutro,
            name: 'Late Night Reprise',
            color: 'oklch(0.58 0.1 45)',
        },
        {
            startBeat: SECTION.fadeOutro,
            endBeat: SECTION.end,
            name: 'Warm Fade',
            color: 'oklch(0.62 0.08 85)',
        },
    ]);
    addMarkers([
        { beat: SECTION.rainIntro, name: 'Rain on Glass' },
        { beat: SECTION.pocketA, name: 'Dusty Pocket' },
        { beat: SECTION.lanternHook, name: 'Amber Hook' },
        { beat: SECTION.tapeBreak, name: 'Tape Drop' },
        { beat: SECTION.finalPocket, name: 'Late Night Reprise' },
        { beat: SECTION.fadeOutro, name: 'Warm Fade' },
    ]);
}

function setMusicalTiming(): void {
    const chords: Parameters<typeof setChordProgression>[0]['chords'] = [];
    for (let beat = 0; beat < TOTAL_BEATS; beat += 8) {
        const { root, quality, duration } = harmonyAtBeat(beat);
        chords.push({ root, quality, duration });
    }
    setChordProgression({ chords, repeatUntilBeat: TOTAL_BEATS });
    setGroove({
        id: 'amber-crumb-mpc-swing',
        name: 'MPC-60 Pocket 64%',
        offsets: [0, 0.12, 0, 0.12],
        resolution: 0.25,
        intensity: 0.64,
    });
}

function seedDeviceStates(tracks: AmberCrumbTracks): Track[] {
    setTrackState({ tracks: tracks.orderedTracks, selectedTrackId: tracks.ampedRhodes.id });
    const content = templateDeviceContent.read('createAmberCrumbDemo');
    const celloDevice = tracks.celloWarmth.devices[0];
    if (celloDevice === undefined) {
        throw new Error(`The "${tracks.celloWarmth.name}" section has no device to carry its Levain state.`);
    }
    if (!setDeviceState({ deviceId: celloDevice.id, state: content.stringSectionState('cello') })) {
        throw new Error(`The "${tracks.celloWarmth.name}" section is missing from the committed track state.`);
    }
    const toasterDevice = tracks.toasterFolder.devices[0];
    if (toasterDevice === undefined) {
        throw new Error(`The "${tracks.toasterFolder.name}" folder has no device to carry its Toaster state.`);
    }
    if (toasterDevice.deviceState === undefined) {
        if (!setDeviceState({ deviceId: toasterDevice.id, state: content.toasterDeviceState() })) {
            throw new Error(`The "${tracks.toasterFolder.name}" Toaster is missing from the committed track state.`);
        }
    }
    const committedTracks = getTrackStoreState()?.tracks;
    if (committedTracks === undefined) {
        throw new Error('The Amber Crumb tracks were not committed.');
    }
    return committedTracks;
}

export async function finalizeAmberCrumb(tracks: AmberCrumbTracks): Promise<void> {
    addArrangementStructure();
    setMusicalTiming();
    const committedTracks = seedDeviceStates(tracks);
    const vcaGroups = [
        createVca({ name: 'Drums VCA', members: tracks.toasterPads.map((pad) => pad.track) }),
        createVca({
            name: 'Bass & Keys VCA',
            members: [tracks.subBass, tracks.ampedRhodes, tracks.feltPiano, tracks.fmBells, tracks.karplusPluck],
        }),
        createVca({
            name: 'Textures VCA',
            members: [tracks.celloWarmth, tracks.grainCloud, tracks.grainStutter],
        }),
    ];
    await finalizeTemplate({
        tracks: committedTracks,
        selectTrackId: tracks.ampedRhodes.id,
        vcaGroups,
        sidechainRoutes: [{ trigger: tracks.toasterFolder, target: tracks.subBass, deviceId: tracks.subSidechainId }],
    });
}
