/**
 * Browser files that must run against the Vite dev server: they, or a helper
 * they import, load `/src/...` module URLs at runtime, and a production build
 * serves no such URLs. A built shard run (CI together with E2E_SPECS; no
 * workflow uses it now, see #8657) serves a production-mode build and
 * routes these files to a dev server instead (see ../../playwright.config.ts).
 * scripts/__tests__/e2eDevServerOnlySpecs.spec.ts keeps this list honest in
 * both directions.
 */
export const devServerOnlySpecs: readonly string[] = [
    'tests/e2e/agentMixingRequest.spec.ts',
    'tests/e2e/agentVibeRun.spec.ts',
    'tests/e2e/agentWorkspace.spec.ts',
    'tests/e2e/applicationModuleRecovery.spec.ts',
    'tests/e2e/aiConfirmApplyUndo.spec.ts',
    'tests/e2e/aiProviderToolAuthority.spec.ts',
    'tests/e2e/audioOwnership.native.spec.ts',
    'tests/e2e/audioToMidiCommitAcceptance.spec.ts',
    'tests/e2e/browserAiWebGpuAdmission.spec.ts',
    'tests/e2e/browserDisplayScale.spec.ts',
    'tests/e2e/builtinDeviceAutomationOffline.spec.ts',
    'tests/e2e/compressorAutoMakeupRender.spec.ts',
    'tests/e2e/compressorBeatZeroExport.spec.ts',
    'tests/e2e/controlGallery.spec.ts',
    'tests/e2e/controlledRecipesEffect.spec.ts',
    'tests/e2e/crossfadeSourceTimingAcceptance.spec.ts',
    'tests/e2e/crdtPersistence.native.spec.ts',
    'tests/e2e/crumbsCompactLayout.spec.ts',
    'tests/e2e/e2eStartupDiagnostics.spec.ts',
    'tests/e2e/elasticTransientWorkerPerformance.spec.ts',
    'tests/e2e/flowCoverage.spec.ts',
    'tests/e2e/grinderOfflineNumericParity.spec.ts',
    'tests/e2e/grinderStackedLstmAdmission.spec.ts',
    'tests/e2e/kokoroNeuralPipeline.spec.ts',
    'tests/e2e/loopStationFirstPassAcceptance.spec.ts',
    'tests/e2e/loopStationSlotsTestId.spec.ts',
    'tests/e2e/sessionLoopStationControlsDeep.spec.ts',
    'tests/e2e/limiterAutoMakeupRender.spec.ts',
    'tests/e2e/metricGoalAdmission.spec.ts',
    'tests/e2e/modulationHaloInteraction.spec.ts',
    'tests/e2e/monoModulationInput.spec.ts',
    'tests/e2e/offlineFaustNoteTiming.spec.ts',
    'tests/e2e/midiCycleTakeAcceptance.spec.ts',
    'tests/e2e/pianoRollDockAcceptance.spec.ts',
    'tests/e2e/pianoRollNoteViewportAcceptance.spec.ts',
    'tests/e2e/punchLoopTakeAcceptance.spec.ts',
    'tests/e2e/projectWorkingView.spec.ts',
    'tests/e2e/recording-folder-reopen.spec.ts',
    'tests/e2e/repitchReference.spec.ts',
    'tests/e2e/sidechainCompressorKeyInput.spec.ts',
    'tests/e2e/sidechainCompressorOfflineParity.spec.ts',
    'tests/e2e/smoke.spec.ts',
    'tests/e2e/spatialPannerArrangementTestId.spec.ts',
    'tests/e2e/transientOnsetRead.spec.ts',
    'tests/e2e/tempoSourceTimeAcceptance.spec.ts',
    'tests/e2e/transientShaperEffect.spec.ts',
    'tests/e2e/voiceDraftBoundaryWorkflow.spec.ts',
    'tests/e2e/workletFrameClockContention.spec.ts',
];
