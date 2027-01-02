import { commandPaletteLabelsPort } from '#/modules/AiRuntime/ports';
import {
    collaborationAssetTransfer,
    findClipWriteRefusal,
    updateKneadClipAudio,
    updateKneadClipState,
} from '#/modules/Arrangement/useCases';
import { midiNoteEditSource } from '#/modules/BrowserAi/useCases';
import { collaborationStore } from '#/modules/Collaboration/stores';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';
import { diagnosticReportOpenerPort } from '#/modules/CommandInterface/ports';
import { COMMAND_PALETTE_LABELS, onboardingTourLauncher } from '#/modules/CommandInterface/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { completeMidiLearn, getMidiLearnState, handleMidiMessage } from '#/modules/ControlSurface/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { cvGateStore } from '#/modules/CvGate/stores';
import {
    setElasticRootIdentityProvider,
    setElasticSensitivityRootIdentityCapture,
} from '#/modules/ElasticAudio/useCases';
import { kneadClipOperations } from '#/modules/Knead/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { midiLearnRouting } from '#/modules/MIDI/useCases';
import { startOnboardingTour } from '#/modules/Onboarding/useCases';
import {
    committedLoopSlotsPort,
    setlistProjection,
    yeastGroundingPort,
    yeastScalarReadPort,
} from '#/modules/Project/ports';
import { cvGateProjection, midiLearnProjection, sampleDiscoverySource } from '#/modules/Project/useCases';
import { libraryStore } from '#/modules/SampleLibrary/stores';
import { searchAgentCatalog } from '#/modules/SampleLibrary/useCases';
import { committedLoopStationStore, readLoopStationRecordingEngaged } from '#/modules/SessionLauncher/stores';
import { setlistStore } from '#/modules/Setlist/stores';
import { loopStationCapturePort } from '#/modules/Transport/ports';
import { openDiagnosticReportDialog } from '#/modules/WorkspaceShell/useCases';
import {
    isSameYeastProcessorSnapshot,
    isYeastScalarControlValue,
    parseYeastArpPattern,
    readYeastDeviceGrounding,
    readYeastDeviceScalarControls,
} from '#/modules/Yeast/useCases';

type SupportingServicePorts = {
    collaborationAssetTransfer: Parameters<typeof collaborationAssetTransfer.configure>[0];
    cvGateProjection: Parameters<typeof cvGateProjection.configure>[0];
    midiLearnRouting: Parameters<typeof midiLearnRouting.configure>[0];
    midiLearnProjection: Parameters<typeof midiLearnProjection.configure>[0];
    setlistProjection: Parameters<typeof setlistProjection.configure>[0];
    midiNoteEditSource: Parameters<typeof midiNoteEditSource.configure>[0];
    onboardingTourLauncher: Parameters<typeof onboardingTourLauncher.configure>[0];
    diagnosticReportOpener: Parameters<typeof diagnosticReportOpenerPort.configure>[0];
    sampleDiscoverySource: Parameters<typeof sampleDiscoverySource.configure>[0];
    loopStationCapture: Parameters<typeof loopStationCapturePort.configure>[0];
    committedLoopSlots: Parameters<typeof committedLoopSlotsPort.configure>[0];
    commandPaletteLabels: Parameters<typeof commandPaletteLabelsPort.configure>[0];
};

let productionPorts: SupportingServicePorts | null = null;

function buildProductionPorts(): SupportingServicePorts {
    return {
        collaborationAssetTransfer: {
            current: getAssetTransfer,
            isSessionActive: () => collaborationStore.value?.isEnabled ?? false,
        },
        cvGateProjection: { readCvGate: () => cvGateStore.value },
        midiLearnRouting: {
            getMidiLearnState,
            completeMidiLearn,
            applyMidiMappings: handleMidiMessage,
        },
        midiLearnProjection: { readMidiLearn: () => midiLearnStore.value },
        setlistProjection: { readSetlist: () => setlistStore.value },
        midiNoteEditSource: { subscribe: (listener) => midiStore.subscribe(listener) },
        onboardingTourLauncher: { startTour: startOnboardingTour },
        diagnosticReportOpener: { open: openDiagnosticReportDialog },
        sampleDiscoverySource: {
            readLibrary: () => libraryStore.value,
            searchCatalog: searchAgentCatalog,
        },
        loopStationCapture: { isRecordingEngaged: readLoopStationRecordingEngaged },
        committedLoopSlots: {
            readSlots: () => committedLoopStationStore.value?.slots ?? [],
            subscribe: (listener) => committedLoopStationStore.subscribe(listener),
        },
        commandPaletteLabels: COMMAND_PALETTE_LABELS,
    };
}

/**
 * Lower-tier modules may not import the modules that orbit them, so the
 * collaboration asset runtime, MIDI learn routing, the saved MIDI learn
 * mappings, the saved CV/gate outputs, the MIDI note edits rendered phrases go
 * stale on, the onboarding tour and the sample catalog reach them through
 * ports this composition root fills. ElasticAudio's transient and sensitivity
 * paths read the project root identity the same way, and Transport asks through
 * a port whether the Loop Station is recording before a seek. Project reads the
 * committed loop slots, and AiRuntime the command palette labels, through ports
 * too. The renderer entry calls this before the first `App` render, and the
 * application bootstrap calls it too, beside `registerDeviceEnginePorts`,
 * because the renderer entry loads the two independently; registering the same
 * ports twice is a no-op.
 */
export function registerSupportingServicePorts(): void {
    productionPorts ??= buildProductionPorts();
    kneadClipOperations.configure({
        updateAudio: updateKneadClipAudio,
        updateState: updateKneadClipState,
        findWriteRefusal: findClipWriteRefusal,
        captureRootIdentity: captureProjectRootIdentity,
    });
    collaborationAssetTransfer.configure(productionPorts.collaborationAssetTransfer);
    cvGateProjection.configure(productionPorts.cvGateProjection);
    midiLearnRouting.configure(productionPorts.midiLearnRouting);
    midiLearnProjection.configure(productionPorts.midiLearnProjection);
    setlistProjection.configure(productionPorts.setlistProjection);
    midiNoteEditSource.configure(productionPorts.midiNoteEditSource);
    onboardingTourLauncher.configure(productionPorts.onboardingTourLauncher);
    diagnosticReportOpenerPort.configure(productionPorts.diagnosticReportOpener);
    sampleDiscoverySource.configure(productionPorts.sampleDiscoverySource);
    loopStationCapturePort.configure(productionPorts.loopStationCapture);
    committedLoopSlotsPort.configure(productionPorts.committedLoopSlots);
    commandPaletteLabelsPort.configure(productionPorts.commandPaletteLabels);
    yeastScalarReadPort.configure(readYeastDeviceScalarControls);
    yeastGroundingPort.configure({
        read: readYeastDeviceGrounding,
        sameSnapshot: isSameYeastProcessorSnapshot,
        parsePattern: parseYeastArpPattern,
        validateScalar: isYeastScalarControlValue,
    });
    setElasticRootIdentityProvider(captureProjectRootIdentity);
    setElasticSensitivityRootIdentityCapture(captureProjectRootIdentity);
}
