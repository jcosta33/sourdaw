import { addMarkers } from '../../projectTemplates/templateHelpers/addMarkers';
import { addSections } from '../../projectTemplates/templateHelpers/addSections';
import { buildDevice } from '../../projectTemplates/templateHelpers/buildDevice';
import { createVca } from '../../projectTemplates/templateHelpers/createVca';
import { finalizeTemplate } from '../../projectTemplates/templateHelpers/finalizeTemplate';
import { setChordProgression } from '../../projectTemplates/templateHelpers/setChordProgression';
import { setGroove } from '../../projectTemplates/templateHelpers/setGroove';
import { setMasterChain } from '../../projectTemplates/templateHelpers/setMasterChain';

import { LAST_BAR_START, SECTION, TOTAL_BEATS } from './concretePulseConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { ConcretePulseTracks } from './createConcretePulseTracks';

function addArrangementStructure(): void {
    addSections([
        { startBeat: SECTION.intro, endBeat: SECTION.groove, name: 'Signal', color: 'oklch(0.5 0.12 185)' },
        { startBeat: SECTION.groove, endBeat: SECTION.lift, name: 'Contact', color: 'oklch(0.56 0.16 32)' },
        { startBeat: SECTION.lift, endBeat: SECTION.breakdown, name: 'Overdrive', color: 'oklch(0.62 0.17 65)' },
        { startBeat: SECTION.breakdown, endBeat: SECTION.ignition, name: 'Weightless', color: 'oklch(0.5 0.1 290)' },
        { startBeat: SECTION.ignition, endBeat: SECTION.final, name: 'Ignition', color: 'oklch(0.62 0.18 25)' },
        { startBeat: SECTION.final, endBeat: SECTION.redline, name: 'Full Circuit', color: 'oklch(0.58 0.17 350)' },
        { startBeat: SECTION.redline, endBeat: SECTION.outro, name: 'Redline', color: 'oklch(0.66 0.2 20)' },
        { startBeat: SECTION.outro, endBeat: SECTION.end, name: 'Decay', color: 'oklch(0.48 0.1 250)' },
    ]);
    addMarkers([
        { beat: SECTION.intro, name: 'Signal' },
        { beat: SECTION.groove, name: 'Bass In' },
        { beat: SECTION.lift, name: 'Cowbell Lift' },
        { beat: SECTION.breakdown, name: 'Beatless' },
        { beat: SECTION.ignition, name: 'Ignition' },
        { beat: SECTION.final, name: 'Full Circuit' },
        { beat: SECTION.redline, name: 'Redline' },
        { beat: SECTION.outro, name: 'Decay' },
        { beat: LAST_BAR_START, name: 'Last Bar' },
    ]);
}

function setMusicalTiming(): void {
    setChordProgression({
        chords: [
            { root: 5, quality: 'min7', duration: 16 },
            { root: 1, quality: 'maj7', duration: 16 },
            { root: 8, quality: 'major', duration: 16 },
            { root: 3, quality: 'major', duration: 16 },
        ],
        repeatUntilBeat: TOTAL_BEATS,
    });
    setGroove({
        id: 'concrete-pulse-push',
        name: 'Concrete Push',
        offsets: [0, 0.018, -0.008, 0.026, 0, 0.018, -0.008, 0.026, 0, 0.018, -0.008, 0.026, 0, 0.018, -0.008, 0.026],
        resolution: 0.25,
        intensity: 0.32,
    });
}

export function setupConcretePulseMaster(masterTrack: Track): string {
    setMasterChain(masterTrack, 'edm');
    const widener = buildDevice({
        type: 'builtin-stereo-widener',
        name: 'Master Width',
        params: { 'width-amount': 1 },
    });
    masterTrack.devices = [...masterTrack.devices, widener];
    return widener.id;
}

function orderedTracks(tracks: ConcretePulseTracks): Track[] {
    return [
        tracks.masterTrack,
        tracks.reverbBus,
        tracks.delayBus,
        tracks.parallelDrumBus,
        tracks.proofBus,
        tracks.drumFolder,
        tracks.kick,
        tracks.clap,
        tracks.closedHat,
        tracks.openHat,
        tracks.cowbell,
        tracks.percussion,
        tracks.toasterFolder,
        ...tracks.toasterPads,
        tracks.bass,
        tracks.melodicFolder,
        tracks.sequence,
        tracks.dubChords,
        tracks.showcaseFolder,
        tracks.subHarmonics,
        tracks.glassBells,
        tracks.naanSitar,
        tracks.pullmanOrgan,
        tracks.levainStrings,
        tracks.crumbsGranular,
        tracks.textureFolder,
        tracks.atmosphere,
        tracks.metal,
    ];
}

function vcaGroups(tracks: ConcretePulseTracks) {
    return [
        createVca({
            name: 'Drums VCA',
            members: [
                tracks.kick,
                tracks.clap,
                tracks.closedHat,
                tracks.openHat,
                tracks.cowbell,
                tracks.percussion,
                ...tracks.toasterPads,
            ],
        }),
        createVca({ name: 'Bass VCA', members: [tracks.bass, tracks.subHarmonics] }),
        createVca({
            name: 'Music VCA',
            members: [tracks.sequence, tracks.dubChords, tracks.glassBells, tracks.naanSitar, tracks.pullmanOrgan],
        }),
        createVca({
            name: 'Texture VCA',
            members: [tracks.atmosphere, tracks.metal, tracks.levainStrings, tracks.crumbsGranular],
        }),
    ];
}

function sidechainRoutes(tracks: ConcretePulseTracks) {
    return [
        { trigger: tracks.kick, target: tracks.bass, deviceId: tracks.bassSidechainId },
        { trigger: tracks.kick, target: tracks.dubChords, deviceId: tracks.chordSidechainId },
        { trigger: tracks.kick, target: tracks.subHarmonics, deviceId: tracks.subSidechainId },
        { trigger: tracks.kick, target: tracks.levainStrings, deviceId: tracks.stringsSidechainId },
    ];
}

export async function finalizeConcretePulse(tracks: ConcretePulseTracks): Promise<void> {
    addArrangementStructure();
    setMusicalTiming();
    await finalizeTemplate({
        tracks: orderedTracks(tracks),
        selectTrackId: tracks.sequence.id,
        vcaGroups: vcaGroups(tracks),
        sidechainRoutes: sidechainRoutes(tracks),
    });
}
