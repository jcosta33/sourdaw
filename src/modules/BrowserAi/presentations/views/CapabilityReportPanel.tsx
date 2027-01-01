import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import {
    defaultTransportState,
    readRecordingEngaged,
    recordingStartStore,
    transportStore,
} from '#/modules/Transport/stores';
import { cn } from '#/utils/Styles/cn';

import { type CapabilityReport, type InferenceThroughput } from '../../models/CapabilityReport';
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

function getUnsupportedDescription(report: Extract<CapabilityReport, { capability: 'unsupported-browser' }>): string {
    if (!report.workerAvailable) {
        return 'Web Workers are unavailable in this runtime';
    }
    if (report.webGpu.status === 'unavailable') {
        return WEBGPU_UNAVAILABLE_LABELS[report.webGpu.reason];
    }
    if (!report.crossOriginIsolated) {
        return 'Cross-origin isolation is not active in this runtime';
    }
    if (!report.opfsAvailable) {
        return 'Origin-private model storage is unavailable in this runtime';
    }
    return 'Browser AI is unavailable in this runtime';
}

function getTierDisplay(webGpuTier: Extract<CapabilityReport, { capability: 'supported' }>['webGpuTier']): {
    label: string;
    className: string;
} {
    if (webGpuTier === 'webgpu-fast') {
        return { label: 'Fast (WebGPU)', className: 'text-text-primary' };
    }
    if (webGpuTier === 'webgpu-slow') {
        return { label: 'Slow (WebGPU)', className: 'text-state-warning' };
    }
    if (webGpuTier === 'not-measured') {
        return { label: 'Not Measured', className: 'text-text-tertiary' };
    }
    return { label: 'Unavailable', className: 'text-state-danger' };
}

function getThroughputValue(inference: InferenceThroughput): string {
    if (inference.status === 'measured') {
        return `${inference.realtimeFactor.toFixed(2)}× real time`;
    }
    return NOT_MEASURED_LABELS[inference.reason];
}

function SupportedCapabilitiesView({
    report,
    onRefresh,
}: {
    report: Extract<CapabilityReport, { capability: 'supported' }>;
    onRefresh: () => void;
}): ReactElement {
    const tier = getTierDisplay(report.webGpuTier);
    const throughputValue = getThroughputValue(report.inference);
    let probeText: string | null = null;
    if (report.inference.status === 'measured') {
        probeText = `${report.inference.modelId} · ${report.inference.executionProviders.join(' → ')}`;
    }
    const opfsLabel = report.opfsAvailable ? 'Available' : 'Unavailable';
    const opfsClassName = report.opfsAvailable ? 'text-text-primary' : 'text-state-danger';

    return (
        <div className="flex w-full min-w-0 flex-col gap-1.5" role="status" aria-label="Browser AI capabilities">
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 text-xs leading-6 text-text-secondary">
                <dt>WebGPU</dt>
                <dd className="text-right text-text-primary">Available</dd>
                <dt>Render Performance</dt>
                <dd className={cn('max-w-[260px] truncate text-right', tier.className)}>
                    <span>{tier.label}</span>
                </dd>
                <dt>Render Throughput</dt>
                <dd
                    className="max-w-[260px] truncate text-right text-text-primary tabular-nums"
                    title={throughputValue}
                >
                    {throughputValue}
                </dd>
                {probeText !== null ? (
                    <>
                        <dt>Probe</dt>
                        <dd className="max-w-[260px] truncate text-right text-text-primary" title={probeText}>
                            {probeText}
                        </dd>
                    </>
                ) : null}
                <dt>Cross-Origin Isolation</dt>
                <dd className="text-right text-text-primary">Available</dd>
                <dt>Web Workers</dt>
                <dd className="text-right text-text-primary">Available</dd>
                <dt>Model Storage (OPFS)</dt>
                <dd className={cn('text-right', opfsClassName)}>{opfsLabel}</dd>
            </dl>
            <div className="flex min-h-[26px] items-center">
                <Button
                    variant="default"
                    size="sm"
                    lamp={false}
                    type="button"
                    onClick={onRefresh}
                    aria-label="Re-detect capabilities"
                >
                    Refresh
                </Button>
            </div>
        </div>
    );
}

function CapabilityStatusMessage({
    title,
    titleClassName,
    description,
    action,
}: {
    title: string;
    titleClassName: string;
    description: string;
    action?: ReactElement;
}): ReactElement {
    return (
        <div className="flex w-full min-w-0 flex-col gap-1.5 text-xs leading-6">
            <div className="flex flex-col">
                <span className={cn('font-medium', titleClassName)}>{title}</span>
                <span className="text-text-tertiary">{description}</span>
            </div>
            {action ? <div className="flex min-h-[26px] items-center">{action}</div> : null}
        </div>
    );
}

function TimedOutCapabilitiesView({
    isTransportBusy,
    onRetry,
}: {
    isTransportBusy: boolean;
    onRetry: () => void;
}): ReactElement {
    const retryTitle = isTransportBusy
        ? 'Stop playback or recording before checking the graphics card'
        : 'Check graphics card availability again';
    return (
        <CapabilityStatusMessage
            title="Graphics Card Check Timed Out"
            titleClassName="text-state-warning"
            description="Couldn't check the graphics card yet."
            action={
                <Button
                    variant="default"
                    size="sm"
                    lamp={false}
                    type="button"
                    disabled={isTransportBusy}
                    title={retryTitle}
                    onClick={onRetry}
                >
                    Check again
                </Button>
            }
        />
    );
}

function UnsupportedCapabilitiesView({
    report,
}: {
    report: Extract<CapabilityReport, { capability: 'unsupported-browser' }>;
}): ReactElement {
    return (
        <div className="flex w-full min-w-0 flex-col text-xs leading-6">
            <div className="flex items-center justify-between gap-4">
                <span className="font-medium text-text-primary">Browser AI Unavailable</span>
                <span className="text-state-danger">Unsupported</span>
            </div>
            <span className="text-text-tertiary">{getUnsupportedDescription(report)}</span>
        </div>
    );
}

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
            <CapabilityStatusMessage
                title="No capabilities detected"
                titleClassName="text-text-primary"
                description="Browser AI capabilities have not been detected yet."
                action={
                    <Button variant="default" size="sm" lamp={false} type="button" onClick={handleRefresh}>
                        Detect Capabilities
                    </Button>
                }
            />
        );
    }

    if (state.phase === 'detecting') {
        return (
            <CapabilityStatusMessage
                title="Detecting…"
                titleClassName="text-text-primary"
                description="Detecting browser AI capabilities."
            />
        );
    }

    if (state.phase === 'error') {
        return (
            <CapabilityStatusMessage
                title="Detection Failed"
                titleClassName="text-state-danger"
                description={`Capability detection failed: ${state.message}`}
                action={
                    <Button variant="destructive" size="sm" lamp={false} type="button" onClick={handleRefresh}>
                        Retry
                    </Button>
                }
            />
        );
    }

    if (state.phase === 'timed-out') {
        return <TimedOutCapabilitiesView isTransportBusy={isTransportBusy} onRetry={handleRetryCheck} />;
    }

    const { report } = state;

    if (report.capability !== 'supported') {
        return <UnsupportedCapabilitiesView report={report} />;
    }

    return <SupportedCapabilitiesView report={report} onRefresh={handleRefresh} />;
}
