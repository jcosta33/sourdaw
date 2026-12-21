import {
    getDeviceContractVersionForCommand,
    getDeviceTypesForCommandDeviceIds,
    reserveNextTrackColorForCommand,
} from '#/modules/Arrangement/useCases';
import {
    commandDeviceVersionsPort,
    commandProjectRevisionPort,
    commandTrackDefaultsPort,
    productionBriefAdmissionPort,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
} from '#/modules/Command/useCases';
import {
    agentProjectInspectionPort,
    captureProjectRevision,
    clearActionHistory as clearCrdtActionHistory,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    sessionUndoWitnessStampPort,
    settledProjectRevisionMatchesLiveIgnoringSaveWrites,
} from '#/modules/CrdtDocument/useCases';
import { getExternalPluginContractVersionForCommand } from '#/modules/PluginHost/useCases';
import { productionBriefActionBatchAdmission, subscribeToProductionBriefChanges } from '#/modules/Project/useCases';
import { getYeastCommandDeviceTypes } from '#/modules/Yeast/useCases';

import { captureAgentProjectInspectionState } from './captureCommandBatchPreflightState';

/**
 * Every app action reads these ports on its way through the dispatch kernel and
 * the document persistence queue, and each throws while unfilled. They are
 * filled here, by `bootstrapApplication` and by any page that drives project
 * edits or persistence without booting the app; filling them again replaces the
 * earlier fill with the same values.
 */
export function registerCommandPorts(): void {
    setActionHistoryMetadataPort({
        record: recordActionHistoryEntry,
        recordBatch: recordActionHistoryEntries,
        markReverted: markActionHistoryEntryReverted,
        clear: clearCrdtActionHistory,
    });
    sessionUndoWitnessStampPort.setProvider(stampSessionUndoWitness);
    productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);
    productionBriefAdmissionPort.setSubscription(subscribeToProductionBriefChanges);
    commandProjectRevisionPort.setProvider(captureProjectRevision);
    commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(settledProjectRevisionMatchesLiveIgnoringSaveWrites);
    agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
    // A device on a track keeps the type its track holds; Yeast answers only for a rack action's device that
    // no track holds, so the handler refuses it as a conflict instead of the version capture failing first.
    commandDeviceVersionsPort.setDeviceTypeResolver((input) => ({
        ...getYeastCommandDeviceTypes(input),
        ...getDeviceTypesForCommandDeviceIds(input),
    }));
    commandDeviceVersionsPort.setResolver(
        (deviceType) =>
            getDeviceContractVersionForCommand(deviceType) ?? getExternalPluginContractVersionForCommand(deviceType)
    );
    commandTrackDefaultsPort.setTrackColorProvider(reserveNextTrackColorForCommand);
}
