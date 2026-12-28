import { type KeyboardEvent, type ReactElement, type ReactNode, useEffect, useState } from 'react';

import { Activity, FileUp, Waves } from 'lucide-react';

import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { DEFAULT_A4_REFERENCE_HZ, MAX_A4_REFERENCE_HZ, MIN_A4_REFERENCE_HZ } from '../../models/A4Reference';
import { type DisplayMode } from '../../models/TunerState';
import { HistoryGraph } from '../components/HistoryGraph';
import { NeedleDisplay } from '../components/NeedleDisplay';
import { PolyDisplay } from '../components/PolyDisplay';
import { StrobeDisplay } from '../components/StrobeDisplay';
import { type TunerPanelModel } from '../hooks/useTunerPanel';

const MODES: ReadonlyArray<{ id: DisplayMode; label: string }> = [
    { id: 'needle', label: 'Needle' },
    { id: 'strobe', label: 'Strobe' },
    { id: 'poly', label: 'Poly' },
];

const ANNOUNCE_DEBOUNCE_MS = 750;

type TunerPanelSectionProps = { panel: TunerPanelModel };

/**
 * Returns the latest `message` only after it has stayed unchanged for
 * ANNOUNCE_DEBOUNCE_MS. Telemetry pushes note/cents updates at display rate
 * (the producer polls via requestAnimationFrame, ~60/s on a 60 Hz display);
 * feeding every tick straight into an aria-live region would flood assistive
 * tech. Debouncing announces a stable read instead of a blur of intermediate
 * values.
 */
function useDebouncedAnnouncement(message: string): string {
    const [state, setState] = useState({ message, settled: false });
    if (state.message !== message) {
        setState({ message, settled: false });
    }
    useEffect(() => {
        const timer = setTimeout(() => setState({ message, settled: true }), ANNOUNCE_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [message]);
    if (state.message !== message || !state.settled) {
        return '';
    }
    return message;
}

function ReliableAnnouncement({ summary, detail }: { summary: string; detail: string }): ReactElement {
    const settledSummary = useDebouncedAnnouncement(summary);
    const settledDetail = useDebouncedAnnouncement(detail);
    return <>{settledDetail || settledSummary}</>;
}

function SectionCard({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string;
    children: ReactNode;
}): ReactElement {
    return (
        <DawPluginSectionCard
            className="scoring-window min-w-0"
            title={title}
            detail={detail}
            detailMode="badge"
            titleClassName="text-text-secondary [:root.light_&]:text-[var(--color-accent-indigo)]"
            detailClassName="text-[10px] text-text-secondary"
        >
            {children}
        </DawPluginSectionCard>
    );
}

export function handleDisplayPageScroll(event: KeyboardEvent<HTMLElement>): void {
    const { currentTarget: viewport, key } = event;
    if (
        event.defaultPrevented ||
        event.target !== viewport ||
        (key !== 'PageDown' && key !== 'PageUp') ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        viewport.scrollHeight <= viewport.clientHeight
    ) {
        return;
    }

    // Finish paging before Tab reveals the next control. An animated page scroll can bury it again.
    event.preventDefault();
    const pageHeight = viewport.clientHeight;
    viewport.scrollBy({ top: key === 'PageDown' ? pageHeight : -pageHeight, behavior: 'instant' });
}

export const TunerStatusAnnouncement = ({ panel }: TunerPanelSectionProps): ReactElement => {
    const { pitch } = panel;
    const content = pitch.reliable ? (
        <ReliableAnnouncement key={pitch.summary} summary={pitch.summary} detail={pitch.detail} />
    ) : (
        pitch.unavailableMessage
    );
    return (
        <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
            {content}
        </div>
    );
};

const TunerModeGroup = ({ panel }: TunerPanelSectionProps): ReactElement => (
    <div role="group" aria-label="Display mode" className="flex items-center gap-1">
        {MODES.map((entry) => (
            <Button
                variant="default"
                size="sm"
                key={entry.id}
                type="button"
                aria-pressed={panel.state.mode === entry.id}
                aria-label={`${entry.label} display mode`}
                className="aria-pressed:bg-surface-raised aria-pressed:text-text-primary"
                onClick={() => panel.changeDisplayMode(entry.id)}
            >
                {entry.label}
            </Button>
        ))}
    </div>
);

const ConcertAReference = ({ panel }: TunerPanelSectionProps): ReactElement => (
    <div className="flex items-center gap-1.5">
        <RotaryKnob
            aria-label="Concert A reference"
            value={panel.a4Reference}
            onChange={panel.changeA4Reference}
            min={MIN_A4_REFERENCE_HZ}
            max={MAX_A4_REFERENCE_HZ}
            step={1}
            defaultValue={DEFAULT_A4_REFERENCE_HZ}
            size="md"
            tone="indigo"
        />
        <div className="text-[10px] leading-tight whitespace-nowrap text-text-secondary">
            <span>Concert A</span>
            <div className="font-mono text-xs text-text-primary">{panel.a4Reference} Hz</div>
        </div>
    </div>
);

const TunerPitchReadout = ({ panel }: TunerPanelSectionProps): ReactElement => {
    const { state, pitch } = panel;
    const { noteName, octave } = state;
    const { toneColor, centsText, frequencyText, confidenceText } = pitch;
    return (
        <dl className="col-span-full grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 border-t border-border-soft pt-1 text-[10px] leading-tight text-text-secondary @[570px]:col-span-1 @[570px]:gap-3 @[570px]:border-t-0 @[570px]:border-l @[570px]:pt-0 @[570px]:pl-4">
            <div>
                <dt className="sr-only">Pitch status</dt>
                <dd className={`font-semibold ${toneColor}`}>
                    {pitch.reliable ? (
                        <span className="text-lg @[570px]:text-2xl">
                            <span>
                                {noteName}
                                {octave}
                            </span>{' '}
                            <span className="font-mono @[570px]:text-xl">{centsText}¢</span>
                        </span>
                    ) : (
                        pitch.unavailableMessage
                    )}
                </dd>
            </div>
            <div>
                <dt>Pitch</dt>
                <dd className="font-mono text-xs whitespace-nowrap text-text-primary">{frequencyText}</dd>
            </div>
            <div>
                <dt>Confidence</dt>
                <dd className="font-mono text-xs text-text-primary">{confidenceText}</dd>
            </div>
        </dl>
    );
};

export const TunerHeader = ({ panel }: TunerPanelSectionProps): ReactElement => (
    <header className="mx-auto grid w-full max-w-5xl shrink-0 grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-2 pt-1.5 pb-2 @[570px]:grid-cols-[auto_auto_minmax(0,1fr)] @[570px]:gap-x-5">
        <TunerModeGroup panel={panel} />
        <ConcertAReference panel={panel} />
        <TunerPitchReadout panel={panel} />
    </header>
);

export const TunerPitchDisplaySection = ({ panel }: TunerPanelSectionProps): ReactElement => {
    const { state, pitch } = panel;
    const { reliable, alpha: displayConfidence, centerGlow } = pitch;
    let displayComponent = <PolyDisplay strings={state.polyStrings} />;
    if (state.mode === 'needle') {
        displayComponent = <NeedleDisplay cents={state.cents} active={reliable} confidence={displayConfidence} />;
    } else if (state.mode === 'strobe') {
        displayComponent = <StrobeDisplay cents={state.cents} active={reliable} />;
    }
    return (
        <div className="grid min-w-0 gap-2">
            <div className="scoring-window">
                <div
                    className="flex min-w-0 items-center justify-center px-3 py-2"
                    style={{
                        background: `radial-gradient(circle at 50% 50%, ${centerGlow}, transparent 56%)`,
                    }}
                >
                    {displayComponent}
                </div>
            </div>
            <SectionCard title="Pitch history">
                <HistoryGraph cents={state.cents} active={reliable} />
            </SectionCard>
        </div>
    );
};

export const TunerTemperamentSection = ({ panel }: TunerPanelSectionProps): ReactElement => {
    const { state, scaleImport } = panel;
    const { setInputElement, importError, openFilePicker, handleFileChange } = scaleImport;
    return (
        <SectionCard title="Temperament" detail={state.scaleName ? 'Microtonal' : 'Standard'}>
            <div className="font-mono text-xs wrap-anywhere text-text-primary">
                {state.scaleName || '12-TET (Standard)'}
            </div>
            <input
                ref={setInputElement}
                type="file"
                accept=".scl,.tun"
                className="hidden"
                onChange={handleFileChange}
            />
            <Button
                variant="default"
                size="sm"
                type="button"
                className="h-auto min-h-6 whitespace-normal text-left"
                onClick={openFilePicker}
            >
                <FileUp aria-hidden="true" className="size-3.5" />
                <span>Import Scale (.scl, .tun)</span>
            </Button>
            {importError ? (
                <div role="alert" className="text-[10px] text-state-danger">
                    {importError}
                </div>
            ) : null}
        </SectionCard>
    );
};

export const TunerGuideSection = (): ReactElement => (
    <SectionCard title="Guide">
        <dl className="grid gap-2 text-[11px] text-text-secondary">
            <div className="flex items-center justify-between gap-2">
                <dt className="flex items-center gap-2">
                    <Activity aria-hidden="true" className="size-3.5 text-accent-mint" />
                    Tight zone
                </dt>
                <dd className="font-mono text-text-primary">±2c</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
                <dt className="flex items-center gap-2">
                    <Waves aria-hidden="true" className="size-3.5 text-accent-cyan" />
                    Usable zone
                </dt>
                <dd className="font-mono text-text-primary">±10c</dd>
            </div>
        </dl>
    </SectionCard>
);
