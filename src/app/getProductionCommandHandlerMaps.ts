import { getGenerationHandlers, getAiMidiHandlers } from '#/modules/AiGeneration/useCases';
import { getAiOrganizationHandlers } from '#/modules/AiRuntime/useCases';
import { getArrangementHandlers, getSongStructureHandlers } from '#/modules/Arrangement/useCases';
import { getAnalysisHandlers } from '#/modules/AudioAnalysis/useCases';
import { getFinalFeatureHandlers } from '#/modules/AudioEngine/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { getBacteriaHandlers } from '#/modules/Bacteria/useCases';
import { getRaveHandlers } from '#/modules/BrowserAi/useCases';
import { getCollaborationHandlers } from '#/modules/Collaboration/useCases';
import { getMacroHandlers, getUndoRedoHandlers, getUndoTreeHandlers } from '#/modules/Command/useCases';
import { getControlRoomHandlers } from '#/modules/ControlRoom/useCases';
import { getControlSurfaceHandlers } from '#/modules/ControlSurface/useCases';
import { getDrumPreviewBranchHandlers } from '#/modules/CrdtDocument/useCases';
import { getCrustHandlers } from '#/modules/Crust/useCases';
import { getCvGateHandlers } from '#/modules/CvGate/useCases';
import { getDawProjectHandlers } from '#/modules/DawInterchange/useCases';
import { getElasticAudioHandlers } from '#/modules/ElasticAudio/useCases';
import { getFermenterHandlers } from '#/modules/Fermenter/useCases';
import { getGlutenHandlers } from '#/modules/Gluten/useCases';
import { getGrandBouleHandlers } from '#/modules/GrandBoule/useCases';
import { getGrinderHandlers } from '#/modules/Grinder/useCases';
import { getPitchHandlers } from '#/modules/Knead/useCases';
import { getLevainHandlers } from '#/modules/Levain/useCases';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    getWebMidiInputHandlers,
} from '#/modules/MIDI/useCases';
import { getPluginHostHandlers } from '#/modules/PluginHost/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { getVersionControlHandlers } from '#/modules/ProjectVersioning/useCases';
import { getProofHandlers } from '#/modules/Proof/useCases';
import { getPunchRecordingHandlers } from '#/modules/PunchRecording/useCases';
import { getRoutingHandlers } from '#/modules/Routing/useCases';
import { getSampleLibraryHandlers } from '#/modules/SampleLibrary/useCases';
import { loopStationStore } from '#/modules/SessionLauncher/stores';
import { getSessionLauncherHandlers } from '#/modules/SessionLauncher/useCases';
import { getSetlistHandlers } from '#/modules/Setlist/useCases';
import { getToasterHandlers } from '#/modules/Toaster/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getWorkspaceHandlers, getScratchPadHandlers } from '#/modules/WorkspaceShell/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';

export function getProductionCommandHandlerMaps(input: { canMutateBranchMetadata: () => boolean }) {
    return [
        getArrangementHandlers(),
        getSampleLibraryHandlers(),
        // A queued finish still records to its boundary; finishing waits for its terminal capture.
        getTransportHandlers(
            () =>
                loopStationStore.value?.slots.some(
                    ({ state }) =>
                        state === 'recording' ||
                        state === 'overdubbing' ||
                        state === 'queuedFinish' ||
                        state === 'finishing'
                ) ?? false
        ),
        getSessionLauncherHandlers(),
        getSetlistHandlers(),
        getPunchRecordingHandlers(),
        getWorkspaceHandlers(),
        getAutomationHandlers(),
        getAudioRenderingHandlers(),
        getGenerationHandlers(),
        getAnalysisHandlers(),
        getCollaborationHandlers(),
        getPluginHostHandlers(),
        getAiMidiHandlers(),
        getAiOrganizationHandlers(),
        getChordTrackHandlers(),
        getMidiNoteTransformHandlers(),
        getDrumPreviewBranchHandlers({ canMutateBranchMetadata: input.canMutateBranchMetadata }),
        getMidiGrooveHandlers(),
        getControlSurfaceHandlers(),
        getScratchPadHandlers(),
        getMacroHandlers(),
        getUndoRedoHandlers(),
        getUndoTreeHandlers(),
        getPitchHandlers(),
        getSongStructureHandlers(),
        getProjectHandlers(),
        getVersionControlHandlers(),
        getDawProjectHandlers(),
        getElasticAudioHandlers(),
        getFinalFeatureHandlers(),
        getCvGateHandlers(),
        getBacteriaHandlers(),
        getFermenterHandlers(),
        getGrandBouleHandlers(),
        getLevainHandlers(),
        getToasterHandlers(),
        getCrustHandlers(),
        getGlutenHandlers(),
        getGrinderHandlers(),
        getProofHandlers(),
        getRoutingHandlers(),
        getWebMidiInputHandlers(),
        getRaveHandlers(),
        getControlRoomHandlers(),
        getYeastHandlers(),
    ] as const;
}
