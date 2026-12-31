/**
 * Top-level Crumbs panel view.
 * Composes the window's title row, CrumbsControls, WaveformDisplay, PadGrid and SliceOverlay
 * into the full crumbs interface.
 */

import { type ReactElement, type ReactNode, useEffect, useId, useState } from 'react';

import { Circle, Cpu, Volume2 } from 'lucide-react';

import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';

import { midiNoteToName } from '../../models/CrumbsTypes';
import { crumbsEngineAttachmentStore } from '../../stores/crumbsEngineAttachmentStore';
import { crumbsNativeLifecycleStore } from '../../stores/crumbsNativeLifecycleStore';
import { crumbsRecordingStore } from '../../stores/crumbsRecordingStore';
import { defaultCrumbsState, crumbsStore } from '../../stores/crumbsStore';
import { defaultPadState, padStore, ensurePadInstance, reorderPad, selectPad } from '../../stores/padStore';
import { defaultSliceState, sliceStore, ensureSliceInstance, setActiveSlice } from '../../stores/sliceStore';
import { ensureCrumbsInstanceFromProject } from '../../useCases/crumbsLifecycle/ensureCrumbsInstanceFromProject';
import { readCrumbsEngineReadiness } from '../../useCases/crumbsLifecycle/readCrumbsEngineReadiness';
import { handleCrumbsFileDrop } from '../../useCases/handleFileDrop';
import { hydrateCrumbsParametersFromProject } from '../../useCases/hydrateCrumbsParametersFromProject';
import { subscribeToPosition } from '../../useCases/positionTracking';
import { armCrumbsRecording } from '../../useCases/recording/armCrumbsRecording';
import { stopCrumbsRecording } from '../../useCases/recording/stopCrumbsRecording';
import { syncCrumbsRecordingState } from '../../useCases/recording/syncCrumbsRecordingState';
import { switchCrumbsMode } from '../../useCases/setCrumbsMode';
import { setCrumbsParamWithAudio } from '../../useCases/setCrumbsParamWithAudio';
import { detectAndApplyLoopPoints } from '../../useCases/smartLoopPoints';
import { triggerPadOn } from '../../useCases/triggerPad/triggerPadOn';
import { debouncedUpdateMarkerPosition } from '../../useCases/updateSliceMarker/debouncedUpdateMarkerPosition';
import { detectAndSetSlices } from '../../useCases/updateSliceMarker/detectAndSetSlices';
import { updateVoiceStack } from '../../useCases/voiceStacking';
import { CrumbsControls } from '../components/CrumbsControls';
import { PadGrid } from '../components/PadGrid';
import { SliceOverlay } from '../components/SliceOverlay';
import { WaveformDisplay } from '../components/WaveformDisplay';

import { CrumbsPanelHeader } from './CrumbsPanelHeader';

const SectionCard = ({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string;
    children: ReactNode;
}): ReactElement => (
    <DawPluginSectionCard
        aria-label={title}
        className="crumbs-window min-w-0 shrink-0 gap-2 p-2.5 @2xl:p-3"
        title={title}
        detail={detail}
        titleClassName="text-[var(--color-accent-lavender)]/70"
    >
        {children}
    </DawPluginSectionCard>
);

function selectProjectParameterValues(state: TrackStoreState | null, deviceId: string): Record<string, number> | null {
    for (const track of state?.tracks ?? []) {
        const device = track.devices.find((candidate) => candidate.id === deviceId);
        if (device) {
            return device.parameterValues;
        }
    }
    return null;
}

const SliceAutoDetectControl = ({
    deviceId,
    sampleLoaded,
}: {
    deviceId: string;
    sampleLoaded: boolean;
}): ReactElement => {
    const hintId = useId();

    return (
        <Row align="center" wrap gap={2}>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className="rounded-md bg-white/[0.06] px-3 py-1.5 text-[10px] font-medium text-foreground/80 transition-colors hover:bg-white/[0.1]"
                disabled={!sampleLoaded}
                aria-describedby={sampleLoaded ? undefined : hintId}
                onClick={() => detectAndSetSlices(deviceId, 'superflux')}
            >
                Auto-detect slices
            </Button>
            {sampleLoaded ? null : (
                <span id={hintId} className="text-[10px] text-muted-foreground">
                    Drop a sample to auto-detect slices.
                </span>
            )}
        </Row>
    );
};

const SamplerStatus = ({
    activeVoices,
    engineReady,
    isLoading,
}: {
    activeVoices: number;
    engineReady: boolean | null;
    isLoading: boolean;
}): ReactElement => {
    let statusLabel = 'Ready';
    if (engineReady === false) {
        statusLabel = 'Engine unavailable';
    } else if (engineReady === null || isLoading) {
        statusLabel = 'Loading...';
    }

    return (
        <Row role="group" aria-label="Status" wrap gap={1}>
            {activeVoices > 0 ? (
                <DawPluginLed tone="lavender" className="flex items-center gap-1 py-0.5">
                    <Cpu aria-hidden="true" className="size-3" />
                    {activeVoices} voices
                </DawPluginLed>
            ) : null}
            <DawPluginLed
                role="status"
                tone={engineReady === false ? 'danger' : 'lavender'}
                className="flex items-center gap-1 py-0.5"
            >
                <Volume2 aria-hidden="true" className="size-3" />
                {statusLabel}
            </DawPluginLed>
        </Row>
    );
};

export const CrumbsPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    // §209.1 — Typed defaults instead of non-null assertion on live values.
    const state = useStoreSelector(crumbsStore, (s) => s?.[deviceId] ?? defaultCrumbsState);
    const pads = useStoreSelector(padStore, (s) => s?.[deviceId] ?? defaultPadState);
    const slices = useStoreSelector(sliceStore, (s) => s?.[deviceId] ?? defaultSliceState);
    const projectParameterValues = useStoreSelector(trackStore, (project) =>
        selectProjectParameterValues(project, deviceId)
    );
    // Read rather than remembered, so the LED follows the engine instead of one
    // promise resolved at mount. {@link readCrumbsEngineReadiness} states what
    // each witness is worth.
    const attachedNatively = useStoreSelector(crumbsEngineAttachmentStore, (ids) => ids?.has(deviceId) === true);
    const hasInstanceState = useStoreSelector(crumbsStore, (instances) => instances?.[deviceId] !== undefined);
    const nativeLifecycle = useStore(crumbsNativeLifecycleStore)[deviceId];

    const [isDragOver, setIsDragOver] = useState(false);
    const tabsId = useId();
    const panelId = useId();
    const recording = useStoreSelector(crumbsRecordingStore, (instances) => instances?.[deviceId]);
    const recordingPhase = recording?.phase ?? 'idle';
    const recordingActive = ['preparing', 'waiting', 'recording', 'finishing'].includes(recordingPhase);
    const recordingLabels = {
        idle: 'Idle',
        preparing: 'Preparing...',
        waiting: 'Waiting...',
        recording: 'Recording...',
        finishing: 'Finishing...',
        completed: 'Completed',
        cancelled: 'Cancelled',
        failed: 'Failed',
    };
    // The native instance is not this panel's to own (#4204): it follows the
    // device's presence on the project, created and destroyed by
    // `syncCrumbsNativeInstances`, so the sampler sounds whether or not anyone
    // has this window open. The panel only ensures the stores it reads, for the
    // browser build and for the frame before the sync's own ensure lands.
    useEffect(() => {
        // Seeded from project truth, not from the module default: on a reload the
        // panel can mount before the engine chain is built, and a default entry
        // written first would shadow the saved sample for the rest of the session.
        ensureCrumbsInstanceFromProject(deviceId);
        ensurePadInstance(deviceId);
        ensureSliceInstance(deviceId);
        void syncCrumbsRecordingState(deviceId, 'reconcile');
    }, [deviceId]);

    useEffect(() => {
        if (projectParameterValues) {
            hydrateCrumbsParametersFromProject(deviceId);
        }
    }, [deviceId, projectParameterValues]);

    if (!state || !pads) {
        return <div className="h-full" />;
    }

    const {
        activeSample,
        mode,
        envelope,
        filterCutoff,
        filterResonance,
        masterGain,
        tune,
        pan,
        activeVoices,
        isLoading,
        voiceStack,
    } = state;

    const engineReady = readCrumbsEngineReadiness({ attachedNatively, hasInstanceState, nativeLifecycle });

    return (
        <div
            role="region"
            aria-label="Crumbs controls"
            className="@container/crumbs relative flex h-full min-h-0 min-w-0 flex-col"
            onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                setIsDragOver(true);
            }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={(e) => {
                setIsDragOver(false);
                void handleCrumbsFileDrop(deviceId, e.nativeEvent);
            }}
        >
            {isDragOver ? (
                <Row
                    justify="center"
                    className="pointer-events-none absolute inset-0 z-10 border-2 border-dashed border-[var(--color-accent-lavender)] bg-[var(--color-accent-lavender)]/5"
                >
                    <span className="text-sm font-medium text-[var(--color-accent-lavender)]">Drop sample here</span>
                </Row>
            ) : null}
            <CrumbsPanelHeader
                fileName={activeSample?.fileName ?? null}
                mode={mode}
                tabsId={tabsId}
                panelId={panelId}
                onModeChange={(nextMode) => switchCrumbsMode(deviceId, nextMode)}
            />
            <Stack
                as="section"
                aria-label="Sampler controls and sample details"
                tabIndex={0}
                className="device-window-scroller min-h-0 min-w-0 flex-1 scroll-py-2 overflow-y-auto overscroll-contain focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-border-focus"
            >
                <Stack shrink={false} className="device-window-content">
                    <CrumbsControls
                        mode={mode}
                        envelope={envelope}
                        filterCutoff={filterCutoff}
                        filterResonance={filterResonance}
                        masterGain={masterGain}
                        tune={tune}
                        pan={pan}
                        voiceStack={voiceStack}
                        onParamChange={(paramId, value, isTransient) =>
                            setCrumbsParamWithAudio(deviceId, paramId, value, isTransient)
                        }
                        onStackChange={(updates, isTransient) => updateVoiceStack(deviceId, updates, isTransient)}
                    />
                </Stack>
                <div aria-hidden="true" className="daw-groove-x h-0.5 shrink-0" />
                <Stack shrink={false} className="device-window-content pt-2.5">
                    <SamplerStatus activeVoices={activeVoices} engineReady={engineReady} isLoading={isLoading} />
                </Stack>
                <div
                    role="tabpanel"
                    id={panelId}
                    aria-labelledby={getDawTabId(tabsId, mode)}
                    className="device-window-content grid shrink-0 grid-cols-1 gap-2 py-2.5 @2xl:grid-cols-2 @2xl:gap-3 @4xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)]"
                >
                    <SectionCard title="Waveform">
                        <div className="relative">
                            <WaveformDisplay
                                instanceId={deviceId}
                                peaks={state.waveformPeaks}
                                totalFrames={activeSample?.frameCount ?? 0}
                                onPositionSubscribe={subscribeToPosition}
                                height={140}
                            />
                            {mode === 'slice' && slices && activeSample ? (
                                <SliceOverlay
                                    markers={slices.markers}
                                    totalFrames={activeSample.frameCount}
                                    activeSliceIndex={slices.activeSliceIndex}
                                    height={140}
                                    onMarkerDrag={(id, pos) => debouncedUpdateMarkerPosition(deviceId, id, pos)}
                                    onSelectSlice={(index) => setActiveSlice(deviceId, index)}
                                />
                            ) : null}
                        </div>
                    </SectionCard>
                    <SectionCard title="Sample">
                        <Row align="stretch" wrap gap={2}>
                            {activeSample ? (
                                <>
                                    <DawPluginMetricTile
                                        className="crumbs-window min-w-[80px]"
                                        label="Rate"
                                        value={`${(activeSample.sampleRate / 1000).toFixed(1)}k`}
                                        detail="Sample rate"
                                    />
                                    <DawPluginMetricTile
                                        className="crumbs-window min-w-[80px]"
                                        label="Duration"
                                        value={`${activeSample.durationSecs.toFixed(2)}s`}
                                        detail="Length"
                                    />
                                    <DawPluginMetricTile
                                        className="crumbs-window min-w-[80px]"
                                        label="Root"
                                        value={
                                            activeSample.detectedRoot !== null
                                                ? midiNoteToName(activeSample.detectedRoot)
                                                : '—'
                                        }
                                        detail="Detected pitch"
                                    />
                                    <DawPluginMetricTile
                                        className="crumbs-window min-w-[80px]"
                                        label="BPM"
                                        value={
                                            activeSample.detectedBpm !== null
                                                ? `${activeSample.detectedBpm.toFixed(1)}`
                                                : '—'
                                        }
                                        detail="Estimated tempo"
                                    />
                                    <DawPluginMetricTile
                                        className="crumbs-window min-w-[80px]"
                                        label="Type"
                                        value={activeSample.category}
                                        detail="Classification"
                                    />
                                </>
                            ) : (
                                <div className="py-4 text-center text-[10px] text-muted-foreground/50">
                                    Drop a sample to begin
                                </div>
                            )}
                        </Row>
                    </SectionCard>
                    {mode === 'drum' ? (
                        <SectionCard title="Pad bay" detail="Trigger pads to play samples">
                            <PadGrid
                                key={deviceId}
                                pads={pads.pads}
                                selectedIndex={pads.selectedPadIndex}
                                onSelectPad={(index) => selectPad(deviceId, index)}
                                onTriggerPad={(index) => triggerPadOn(deviceId, index, 100)}
                                onReorderPad={(from, to) => reorderPad(deviceId, from, to)}
                            />
                        </SectionCard>
                    ) : null}
                    {mode === 'record' ? (
                        <SectionCard title="Recorder" detail="SP-404 style threshold capture">
                            <Stack gap={2}>
                                <Row gap={2}>
                                    <Circle
                                        className={`size-3 ${recordingPhase === 'recording' ? 'icon-dot fill-red-500 text-red-500' : 'fill-none text-foreground/40'}`}
                                    />
                                    <span className="text-[10px] text-foreground/70">
                                        {recordingLabels[recordingPhase]}
                                    </span>
                                </Row>
                                <Row align="stretch" gap={2}>
                                    <Button
                                        variant="bare"
                                        size="bare"
                                        type="button"
                                        className="rounded-md bg-white/[0.06] px-3 py-1.5 text-[10px] font-medium text-foreground/80 transition-colors hover:bg-white/[0.1]"
                                        disabled={recordingActive}
                                        onClick={() => {
                                            armCrumbsRecording(deviceId, 0.01, pads.selectedPadIndex, 60).catch(
                                                (error: unknown) => {
                                                    logger.warn('Failed to arm crumbs recording:', error);
                                                }
                                            );
                                        }}
                                    >
                                        Arm
                                    </Button>
                                    <Button
                                        variant="bare"
                                        size="bare"
                                        type="button"
                                        className="rounded-md bg-white/[0.06] px-3 py-1.5 text-[10px] font-medium text-foreground/80 transition-colors hover:bg-white/[0.1]"
                                        disabled={!recordingActive}
                                        onClick={() => {
                                            stopCrumbsRecording(deviceId).catch((error: unknown) => {
                                                logger.warn('Failed to stop crumbs recording:', error);
                                            });
                                        }}
                                    >
                                        Stop
                                    </Button>
                                </Row>
                                {recording?.failure ? (
                                    <span role="alert" className="text-[10px] text-red-500">
                                        {recording.failure}
                                    </span>
                                ) : null}
                            </Stack>
                        </SectionCard>
                    ) : null}
                    {mode === 'slice' ? (
                        <SectionCard title="Slices" detail={`${slices?.markers.length ?? 0} markers`}>
                            <SliceAutoDetectControl deviceId={deviceId} sampleLoaded={Boolean(activeSample)} />
                        </SectionCard>
                    ) : null}
                    {activeSample ? (
                        <SectionCard title="Loop" detail="Smart loop point detection">
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                className="rounded-md bg-white/[0.06] px-3 py-1.5 text-[10px] font-medium text-foreground/80 transition-colors hover:bg-white/[0.1]"
                                onClick={() => detectAndApplyLoopPoints(deviceId)}
                            >
                                Detect loop points
                            </Button>
                        </SectionCard>
                    ) : null}
                </div>
            </Stack>
        </div>
    );
};
