import { type ReactElement, type RefObject } from 'react';

import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { llmStatusStore, type LlmEngineStatus } from '#/modules/AiRuntime/stores';
import { renderQueueStore } from '#/modules/BrowserAi/stores';

/** The local LLM engine state, not GPU utilisation. */
const AiModelValue = (): ReactElement => {
    const llmStatus = useStore<LlmEngineStatus>(llmStatusStore, { state: 'idle' });

    if (llmStatus.state === 'generating') {
        return <span className="animate-pulse text-[var(--color-accent-lavender)]">active</span>;
    }
    if (llmStatus.state === 'loading') {
        return (
            <span className="text-[var(--color-state-warning)]">loading {Math.round(llmStatus.progress * 100)}%</span>
        );
    }
    if (llmStatus.state === 'ready') {
        return <span className="text-[var(--color-state-success)]">ready</span>;
    }
    if (llmStatus.state === 'error') {
        return (
            <span className="text-state-danger" title={llmStatus.message}>
                failed
            </span>
        );
    }
    return <span>idle</span>;
};

const AiRenderCount = (): ReactElement | null => {
    const renderQueue = useStore(renderQueueStore, { entries: [], cachedPhraseIds: [], phraseStatusMap: {} });
    const activeRenderCount = renderQueue.entries.filter(
        (event) => event.status === 'rendering-browser' || event.status === 'queued' || event.status === 'preparing'
    ).length;

    if (activeRenderCount === 0) {
        return null;
    }
    return (
        <DawReadoutRow
            label="AI Render"
            value={
                <span className="animate-pulse text-[var(--color-accent-cyan)]">
                    {String(activeRenderCount)} active
                </span>
            }
        />
    );
};

export type AudioStatusMetricsProps = {
    cardEngineWordRef: RefObject<HTMLSpanElement | null>;
    cardEngineHelpRef: RefObject<HTMLParagraphElement | null>;
    cpuBarRef: RefObject<HTMLDivElement | null>;
    cpuTextRef: RefObject<HTMLSpanElement | null>;
    memContainerRef: RefObject<HTMLDivElement | null>;
    memTextRef: RefObject<HTMLSpanElement | null>;
    cardSampleRateRef: RefObject<HTMLSpanElement | null>;
    cardLatencyRef: RefObject<HTMLSpanElement | null>;
};

/**
 * The metric rows of the Audio status card. The frame tick fills them through their refs; until its first
 * frame after the card opens they show a dash rather than a zero nobody measured.
 */
export const AudioStatusMetrics = ({
    cardEngineWordRef,
    cardEngineHelpRef,
    cpuBarRef,
    cpuTextRef,
    memContainerRef,
    memTextRef,
    cardSampleRateRef,
    cardLatencyRef,
}: AudioStatusMetricsProps): ReactElement => (
    <Stack gap={1.5} className="text-[11px] tabular-nums">
        <DawReadoutRow label="Engine" value={<span ref={cardEngineWordRef}>–</span>} />
        {/* Written and shown by the frame tick while there is something for the person to do. */}
        <p ref={cardEngineHelpRef} data-testid="status-engine-help" hidden />
        {/* UI CPU is a main-thread busyness estimate. The lamp on the audio key
            carries audio-thread deadline health, so this stays explicitly qualified. */}
        <DawReadoutRow
            aria-hidden="true"
            label="UI CPU"
            title="Main-thread load estimate (idle time and frame overrun). Not audio-thread load — see the audio lamp's tooltip for missed render deadlines."
            value={
                <span className="inline-flex items-center gap-1">
                    {/* The tick toggles the fill's colour class, so the fill must start on one of the three it owns. */}
                    <DawMeterBar className="w-10" fillClassName="bg-[var(--color-state-success)]" fillRef={cpuBarRef} />
                    <span ref={cpuTextRef} className="w-7 text-right">
                        –
                    </span>
                </span>
            }
        />
        {/* A column, so that the row still spans the card when the tick shows it as a flex box. */}
        <div ref={memContainerRef} className="shrink-0 flex-col" style={{ display: 'none' }}>
            <DawReadoutRow
                aria-hidden="true"
                label="JS MEM"
                title="Renderer JavaScript heap (performance.memory.usedJSHeapSize). Not total process usage — excludes native audio, plugins, sample pools, workers, and GPU memory."
                value={<span ref={memTextRef}>–</span>}
            />
        </div>
        <DawReadoutRow label="AI Model" title="Local AI model state — not GPU utilisation." value={<AiModelValue />} />
        <AiRenderCount />
        <DawReadoutRow label="Sample rate" value={<span ref={cardSampleRateRef}>–</span>} />
        <DawReadoutRow label="Output latency" value={<span ref={cardLatencyRef}>–</span>} />
    </Stack>
);
