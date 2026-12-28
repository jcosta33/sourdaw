/**
 * Demo 5 — Nebula Drift
 * ~5:00 @ 76 BPM | A minor / modal drift | Tangerine Dream–inspired atmosphere.
 *
 * Toaster: parent track is a **folder** that **hosts** the Toaster
 * device; **16 child** MIDI tracks (one per pad) use `devices: []` and `outputId = parent.id`
 * so MIDI routes to the parent’s Toaster and audio sums on the parent strip. Folder strips are
 * skipped by ensureTrackStrips — projectTrackToLiveStrip publishes its validated
 * initialization snapshot before the parent is used as a child output.
 *
 * Toaster pads: MIDI is split into **section clips** (Intro / Build / Peak / Break / Outro); empty
 * sections are omitted. Notes use **clip-relative** beats and GM pitches `36 + padIndex`.
 * Toaster folder + pad tracks use **muted oklch** strip/clip colors (not the kit’s bright PAD_COLORS).
 */
import { assertReleaseAdmittedDevices } from '#/infra/release/deviceReleaseAdmission';
import { projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import { waitForDevices } from '#/modules/AudioEngine/useCases';
import { setMidiStoreState } from '#/modules/MIDI/useCases';
import { ensureTrackStrips, seedTransportForNewProject } from '#/modules/Transport/useCases';

import { projectStore } from '../../../stores/projectStore';
import { createFreshProjectMetadata } from '../../createFreshProjectMetadata';
import { committedProject } from '../../projectPersistence/helpers/committedProjectAuthority';
import { reportDeviceReadinessWhenSettled } from '../../projectTemplates/templateHelpers/reportDeviceReadinessWhenSettled';
import { syncArrangement } from '../demoUtils/syncArrangement';

import { addNebulaDriftMidi } from './addNebulaDriftMidi';
import { configureNebulaDriftDevices } from './configureNebulaDriftDevices';
import { createNebulaDriftTracks } from './createNebulaDriftTracks';
import { finalizeNebulaDrift } from './finalizeNebulaDrift';
import { mixNebulaDrift } from './mixNebulaDrift';
import { bpm, TB } from './nebulaDriftConstants';
import { restoreNebulaDriftAutomation } from './restoreNebulaDriftAutomation';
import { seedNebulaToasterState } from './seedNebulaToasterState';

export function demo5_NebulaDrift(): void {
    const nebula = createNebulaDriftTracks();
    const tracks = nebula.orderedTracks;
    configureNebulaDriftDevices(nebula);
    mixNebulaDrift(nebula);
    const notesByClipId = addNebulaDriftMidi(nebula);

    assertReleaseAdmittedDevices(tracks);
    const committedTracks = seedNebulaToasterState(tracks, nebula.toasterFolder, nebula.tLeadMoog.id);

    setMidiStoreState({
        notesByClipId,
        ccByClipId: {},
        pitchBendByClipId: {},
    });

    seedTransportForNewProject({ tempo: bpm, loopEnd: TB, isLooping: true });
    restoreNebulaDriftAutomation(nebula);
    finalizeNebulaDrift(nebula);

    syncArrangement(committedTracks);

    projectTrackToLiveStrip({ trackId: nebula.toasterFolder.id });

    const projectMetadata = createFreshProjectMetadata({
        name: 'Nebula Drift (Demo)',
        loading: true,
        // Ready is NOT latched here — same seam as initProject. This demo runs as
        // an app-action template inside executeAppAction; latching `initialized`
        // before its track/selection writes settle lets the late-landing writes
        // clobber a user's early track click (CC-10). createFromTemplate publishes
        // the ready latch after the action completes.
        initialized: false,
    });
    projectStore.set(projectMetadata);

    ensureTrackStrips();
    // Same rule as finalizeTemplate: report readiness behind the workspace, so a
    // progressing Levain admission cannot hold this app action (and the launch
    // overlay) open until the bank commits. Capture the committed generation so
    // the report is suppressed once the user leaves this project.
    const committedGeneration = committedProject.generation;
    reportDeviceReadinessWhenSettled(waitForDevices(), committedGeneration);
}
