// Public contract surface for cross-module project access.
export { newProject } from './projectPersistence/newProject';
export { discardProjectChanges } from './projectPersistence/discardProjectChanges';
export { getProjectSnapshotKey } from './projectPersistence/getProjectSnapshotKey';
export { quiesceProjectSession } from './projectPersistence/quiesceProjectSession';
export { cancelProjectSessionQuiesce } from './projectPersistence/cancelProjectSessionQuiesce';
export { captureProjectTransitionAuthority } from './projectPersistence/captureProjectTransitionAuthority';
export { captureArrangementMediaAuthority } from './captureArrangementMediaAuthority';
export { prepareProjectSaveSnapshot } from './projectPersistence/saveProject/prepareProjectSaveSnapshot';
export { saveProject } from './projectPersistence/saveProject/saveProject';
export { saveProjectBeforeReplacement } from './projectPersistence/saveProject/saveProjectBeforeReplacement';
export { settleOutgoingProject } from './projectPersistence/saveProject/settleOutgoingProject';
export { confirmBranchLoss } from './projectPersistence/saveProject/confirmBranchLoss';
export { pendingProjectReplacements } from './projectPersistence/pendingProjectReplacements';
export { markDirty } from './projectPersistence/saveProject/markDirty';
export { initGrooveTemplateDirtyTracking } from './projectPersistence/saveProject/initGrooveTemplateDirtyTracking';
export { initProjectDirtyTracking } from './projectPersistence/saveProject/initProjectDirtyTracking';
export { initPluginStateDirtyTracking } from './projectPersistence/saveProject/initPluginStateDirtyTracking';
export { loadProject } from './projectPersistence/loadProject';
export { openSharedProject } from './projectPersistence/openSharedProject';
export { openStartupBrowserCopy } from './projectPersistence/openStartupBrowserCopy';
export { reconnectStartupProjectFolder } from './projectPersistence/reconnectStartupProjectFolder';
export { setProjectIdentityTransitionDependencies } from './projectPersistence/projectIdentityTransitionDependencies';
export { projectLifecycleRegistry } from './projectPersistence/projectLifecycleRegistry';
export { resetProjectStoresForProject } from './projectPersistence/resetProjectStoresForProject';
export { whenProjectIdentityTransitionDependenciesConfigured } from './projectPersistence/whenProjectIdentityTransitionDependenciesConfigured';
export { failProjectIdentityTransitionDependencies } from './projectPersistence/failProjectIdentityTransitionDependencies';
export { renameProject } from './projectPersistence/saveProject/renameProject';
export { importSclFile } from './importSclFile';
export { finishProjectLoading } from './finishProjectLoading';
export { getNewerProjectVersionMessage } from './projectPersistence/helpers/getNewerProjectVersionMessage';
export { isNewerProjectVersionError } from './projectPersistence/helpers/isNewerProjectVersionError';
export { reportProjectLoadFailure } from './reportProjectLoadFailure';
export { setProjectKeyRoot } from './setProjectKeyRoot';
export { setProjectScaleName } from './setProjectScaleName';
export { pickFiles } from './fileDialog';
export { locateMissingMedia } from './locateMissingMedia';
export { createFromTemplate } from './projectTemplates/templateDefinitions/createFromTemplate';
export { getTemplates } from './projectTemplates/templateDefinitions/getTemplates';
export { getProjectHandlers } from './getProjectHandlers';
export {
    doesProductionBriefAllowActionBatch,
    productionBriefActionBatchAdmission,
} from './doesProductionBriefAllowActionBatch';
export { subscribeToProductionBriefChanges } from './subscribeToProductionBriefChanges';
export { collectProtectedScopes } from './collectProtectedScopes';
export { isProjectWideScope } from './isProjectWideScope';
export { getProjectScopedBriefLock } from './getProjectScopedBriefLock';
export { repairProjectData } from './repairProjectData';
export { unlockProjectScopedBrief } from './unlockProjectScopedBrief';
export { acceptCreativeIntent } from './acceptCreativeIntent';
export { querySemanticProject } from './semanticProjectQueries';
export { bindMusicalContentQuery } from './bindMusicalContentQuery';
export { captureMusicalContentBinding } from './captureMusicalContentBinding';
export { queryAgentDiscovery } from './queryAgentDiscovery';
export { parseSemanticProjectQueryInput } from './parseSemanticProjectQueryInput';
export { getSemanticProjectQueryFiltersSchema } from './getSemanticProjectQueryFiltersSchema';
export { parseAgentDiscoveryInput } from './parseAgentDiscoveryInput';
export { agentCapabilityDiscoveryPort } from './agentCapabilityDiscoveryPort';
export { rackProcessorReader } from './projectPersistence/fileIO/rackProcessorReader';
export { cvGateProjection } from './projectPersistence/fileIO/cvGateProjection';
export { midiLearnProjection } from './projectPersistence/fileIO/midiLearnProjection';
export { sampleDiscoverySource } from './agentDiscovery/sampleDiscoverySource';
export { templateArpeggiatorAuthoring } from './projectTemplates/templateHelpers/templateArpeggiatorAuthoring';
export { templateDeviceContent } from './projectTemplates/templateHelpers/templateDeviceContent';
export { storedDrumVoices } from './storedDrumVoices';
export { getProjectProtocolContracts } from './getProjectProtocolContracts';
export { getAgentProjectModelContract } from './getAgentProjectModelContract';
export { getDurableProjectOwnerId } from './getDurableProjectOwnerId';

export { exportProjectFile } from './projectPersistence/fileIO/exportProjectFile';
export { importProjectFromPath } from './projectPersistence/fileIO/importProjectFromPath';
export { pickAndImportProjectFile } from './projectPersistence/fileIO/pickAndImportProjectFile';

export { buildProjectData } from './projectPersistence/fileIO/buildProjectData'; // interchange contract
export { applyImportedProjectData } from './projectPersistence/fileIO/applyImportedProjectData'; // interchange contract
export { runProjectLoadTransaction } from './projectPersistence/helpers/runProjectLoadTransaction'; // interchange contract

export { verifyAudioBufferReferences } from './projectPersistence/helpers/verifyAudioBufferReferences';
export { initMissingMediaTracking } from './projectPersistence/helpers/initMissingMediaTracking';
export { reportMissingMediaAfterReplay } from './reportMissingMediaAfterReplay';

export { getRecentProjects, recentProjectChanges } from './recentProjects/helpers';
export { SAVED_PROJECT_NAVIGATION_LABELS } from './savedProjectNavigationLabels';
export { isOpenProjectKey } from './recentProjects/isOpenProjectKey';
export { listStoredProjects } from './recentProjects/listStoredProjects';
export { loadRecentProject } from './recentProjects/loadRecentProject';
export { collectDurableOwnedAudioBufferIds } from './projectPersistence/durableOwnership/collectDurableOwnedAudioBufferIds';
export { collectTrackStateAudioBufferIds } from './projectPersistence/helpers/collectTrackStateAudioBufferIds';

export { isNativeProjectRuntimeAvailable } from './isNativeProjectRuntimeAvailable'; // export-runtime check

export { agentAssetFileBoundary } from './agentAssetFileBoundary';

export { getCanonicalTrackRole } from './getCanonicalTrackRole';
export { getCanonicalTrackRoleOptions } from './getCanonicalTrackRoleOptions';
export { setTrackCanonicalRole } from './setTrackCanonicalRole';
export { composeProductionBriefUpdate } from './composeProductionBriefUpdate';
export { describeProductionBriefChange } from './describeProductionBriefChange';
export { getProductionBriefUpdateLimits } from './getProductionBriefUpdateLimits';
export { resolveMusicalContentReadScope } from './resolveMusicalContentReadScope';
export { musicalContentBindingIsCurrent } from './musicalContentBindingIsCurrent';
export { readYeastDeviceControls } from './readYeastDeviceControls';

export { readYeastCommandGrounding } from './readYeastCommandGrounding';
export { parseYeastCommandArpPattern } from './parseYeastCommandArpPattern';
export { isYeastCommandScalarValue } from './isYeastCommandScalarValue';

export { isSameYeastCommandSnapshot } from './isSameYeastCommandSnapshot';

export { createProjectBackup } from './projectBackups/createProjectBackup';
export { findNewestValidProjectBackup } from './projectBackups/findNewestValidProjectBackup';
export { listProjectBackups } from './projectBackups/listProjectBackups';
export { offerBackupRecoveryForFailedOpen } from './projectBackups/offerBackupRecoveryForFailedOpen';
export { openProjectBackupAsCopy } from './projectBackups/openProjectBackupAsCopy';
export { readProjectBackup } from './projectBackups/readProjectBackup';
export { releaseProjectBackupPin } from './projectBackups/releaseProjectBackupPin';
