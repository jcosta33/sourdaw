import { type ReactElement } from 'react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { DawUtilitySection } from '#/components/daw/DawUtilitySection';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import {
    defaultTransportState,
    readRecordingEngaged,
    recordingStartStore,
    transportStore,
} from '#/modules/Transport/stores';

import { type InferenceThroughput } from '../../models/CapabilityReport';
import { type WebGpuUnavailableReason } from '../../models/WebGpuProbe';
import { capabilityStore } from '../../stores/capabilityStore';
import { detectCapabilities } from '../../useCases/detectCapabilities';

/**
 * Plain-language cause for an absent throughput figure. The panel says which
 * one it is rather than showing a grade it did not earn.
 */
const NOT_MEASURED_LABELS: Record<Extract<InferenceThroughput, { status: 'not-measured' }>['reason'], string> = {
    'not-requested': 'Not measured — press Refresh to run it',
    'no-webgpu': 'Not measured — no WebGPU on this target',
    'model-not-cached': 'Not measured — download Kokoro TTS first',
    'runtime-unavailable': 'Not measured — ONNX runtime failed to start',
    'inference-failed': 'Not measured — the probe render produced no audio',
};

const WEBGPU_UNAVAILABLE_LABELS: Record<WebGpuUnavailableReason, string> = {
    'missing-surface': 'WebGPU is not exposed by this runtime',
    'adapter-unavailable': 'No core WebGPU adapter is available',
    'fallback-adapter': 'Only a software WebGPU fallback adapter is available',
    'device-unavailable': 'The WebGPU adapter could not create a device',
    'probe-failed': 'The WebGPU usability check could not complete',
};

export function CapabilityReportPanel(): ReactElement {
    const state = useStore(capabilityStore, { phase: 'idle' });
    const transportState = useStore(transportStore, defaultTransportState);
    const isRecordingStarting = useStore(recordingStartStore, false);
    const isTransportBusy = transportState.isPlaying || transportState.isRecording || isRecordingStarting;

    const handleRefresh = (): void => {
        void detectCapabilities({ forceRefresh: true, measureInference: true });
    };

    const handleRetryCheck = (): void => {
        if (transportStore.value?.isPlaying === true || readRecordingEngaged()) {
            return;
        }
        void detectCapabilities({ forceRefresh: true, measureInference: false });
    };

    if (!state || state.phase === 'idle') {
        return (
            <DawEmptyState
                compact
                title="No capabilities detected"
                description="Browser AI capabilities have not been detected yet."
                action={
                    <Button size="xs" variant="default" type="button" onClick={handleRefresh}>
                        Detect Capabilities
                    </Button>
                }
            />
        );
    }

    if (state.phase === 'detecting') {
        return <DawEmptyState compact title="Detecting…" description="Detecting browser AI capabilities." />;
    }

    if (state.phase === 'error') {
        return (
            <DawBlockedState
                compact
                title="Detection Failed"
                description={`Capability detection failed: ${state.message}`}
                action={
                    <Button size="xs" variant="destructive" type="button" onClick={handleRefresh}>
                        Retry
                    </Button>
                }
            />
        );
    }

    if (state.phase === 'timed-out') {
        return (
            <DawBlockedState
                compact
                eyebrow="Browser AI"
                title="Graphics Card Check Timed Out"
                description="Couldn't check the graphics card yet."
                action={
                    <Button
                        size="xs"
                        variant="default"
                        type="button"
                        disabled={isTransportBusy}
                        title={
                            isTransportBusy
                                ? 'Stop playback or recording before checking the graphics card'
                                : 'Check graphics card availability again'
                        }
                        onClick={handleRetryCheck}
                    >
                        Check again
                    </Button>
                }
            />
        );
    }

    const { report } = state;

    if (report.capability !== 'supported') {
        let description: string;
        if (!report.workerAvailable) {
            description = 'Web Workers are unavailable in this runtime';
        } else if (report.webGpu.status === 'unavailable') {
            description = WEBGPU_UNAVAILABLE_LABELS[report.webGpu.reason];
        } else if (!report.crossOriginIsolated) {
            description = 'Cross-origin isolation is not active in this runtime';
        } else if (!report.opfsAvailable) {
            description = 'Origin-private model storage is unavailable in this runtime';
        } else {
            description = 'Browser AI is unavailable in this runtime';
        }
        return (
            <DawBlockedState
                compact
                eyebrow="Browser AI"
                title="Browser AI Unavailable"
                description={description}
                action={<DawMicroBadge tone="danger">Unsupported</DawMicroBadge>}
            />
        );
    }

    let tierTone: 'success' | 'peach' | 'danger' | 'muted';
    if (report.webGpuTier === 'webgpu-fast') {
        tierTone = 'success';
    } else if (report.webGpuTier === 'webgpu-slow') {
        tierTone = 'peach';
    } else if (report.webGpuTier === 'not-measured') {
        tierTone = 'muted';
    } else {
        tierTone = 'danger';
    }

    let tierLabel: string;
    if (report.webGpuTier === 'webgpu-fast') {
        tierLabel = 'Fast (WebGPU)';
    } else if (report.webGpuTier === 'webgpu-slow') {
        tierLabel = 'Slow (WebGPU)';
    } else if (report.webGpuTier === 'not-measured') {
        tierLabel = 'Not Measured';
    } else {
        tierLabel = 'Unavailable';
    }

    let throughputValue: string;
    if (report.inference.status === 'measured') {
        throughputValue = `${report.inference.realtimeFactor.toFixed(2)}× real time`;
    } else {
        throughputValue = NOT_MEASURED_LABELS[report.inference.reason];
    }

    return (
        <DawUtilitySection
            title="Browser AI Capabilities"
            actions={
                <Button
                    variant="link"
                    size="inline"
                    type="button"
                    onClick={handleRefresh}
                    aria-label="Re-detect capabilities"
                >
                    Refresh
                </Button>
            }
            role="status"
            aria-label="Browser AI capabilities"
        >
            <Stack gap={1}>
                <DawReadoutRow label="WebGPU" value={<DawMicroBadge tone="success">Available</DawMicroBadge>} />
                <DawReadoutRow
                    label="Render Performance"
                    value={<DawMicroBadge tone={tierTone}>{tierLabel}</DawMicroBadge>}
                />
                <DawReadoutRow label="Render Throughput" value={throughputValue} />
                {report.inference.status === 'measured' ? (
                    <DawReadoutRow
                        label="Probe"
                        value={`${report.inference.modelId} · ${report.inference.executionProviders.join(' → ')}`}
                    />
                ) : null}
                <DawReadoutRow
                    label="Cross-Origin Isolation"
                    value={<DawMicroBadge tone="success">Available</DawMicroBadge>}
                />
                <DawReadoutRow label="Web Workers" value={<DawMicroBadge tone="success">Available</DawMicroBadge>} />
                <DawReadoutRow
                    label="Model Storage (OPFS)"
                    value={
                        <DawMicroBadge tone={report.opfsAvailable ? 'success' : 'danger'}>
                            {report.opfsAvailable ? 'Available' : 'Unavailable'}
                        </DawMicroBadge>
                    }
                />
            </Stack>
        </DawUtilitySection>
    );
}
