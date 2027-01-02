import { type ReactElement, useEffect, useState } from 'react';

import { DawTabStrip, type DawTabStripItem } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { DEFAULT_A4_REFERENCE_HZ, MAX_A4_REFERENCE_HZ, MIN_A4_REFERENCE_HZ } from '../../models/A4Reference';
import { type DisplayMode } from '../../models/TunerState';
import { NeedleDisplay } from '../components/NeedleDisplay';
import { PolyDisplay } from '../components/PolyDisplay';
import { StrobeDisplay } from '../components/StrobeDisplay';
import { type TunerPanelModel } from '../hooks/useTunerPanel';

const MODES: ReadonlyArray<DawTabStripItem<DisplayMode>> = [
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

export const TunerHeaderSlots = ({
    panel,
    tabsId,
    panelId,
}: {
    panel: TunerPanelModel;
    tabsId: string;
    panelId: string;
}): ReactElement => (
    <DevicePanelHeaderSlots
        preset={
            <span className="ml-2 text-[12px] text-text-tertiary">
                {panel.pitch.reliable ? 'Tracking' : 'Waiting for pitch'}
            </span>
        }
        actions={
            <DawTabStrip
                label="Display mode"
                idPrefix={tabsId}
                items={MODES}
                activeId={panel.state.mode}
                onChange={panel.changeDisplayMode}
                panelId={panelId}
                size="title"
            />
        }
    />
);

const ConcertACorner = ({ panel }: TunerPanelSectionProps): ReactElement => (
    <section aria-label="Concert A" className="grid grid-cols-[78px_auto] items-center gap-x-[14px]">
        <RotaryKnob
            size="panel-lg"
            aria-label="Concert A reference"
            aria-valuetext={`${panel.a4Reference} Hz`}
            value={panel.a4Reference}
            onChange={panel.changeA4Reference}
            min={MIN_A4_REFERENCE_HZ}
            max={MAX_A4_REFERENCE_HZ}
            step={1}
            defaultValue={DEFAULT_A4_REFERENCE_HZ}
            arcOrigin={DEFAULT_A4_REFERENCE_HZ}
            arcColor="var(--color-device-scoring)"
            gestureAuthority={panel.a4GestureAuthority}
            onGestureCancel={panel.cancelA4Gesture}
        />
        <div>
            <h2 className="text-[13px] leading-[18px] text-text-primary">Concert A</h2>
            <p className="whitespace-nowrap text-[22px] [font-weight:var(--weight-large)] leading-[28px] tabular-nums text-text-primary">
                {panel.a4Reference} Hz
            </p>
        </div>
    </section>
);

const ZonesLegend = (): ReactElement => (
    <div
        aria-label="Guide"
        className="grid w-fit grid-cols-[8px_auto_auto] items-center gap-x-[8px] gap-y-[4px] text-[11px] leading-[14px] text-text-tertiary"
    >
        <i aria-hidden="true" className="size-2 rounded-[1px] bg-(--color-device-scoring)" />
        <span>Tight zone</span>
        <b className="font-medium text-text-primary">±2 ct</b>
        <i aria-hidden="true" className="size-2 rounded-[1px] bg-(--color-part-amber)" />
        <span>Usable zone</span>
        <b className="font-medium text-text-primary">±10 ct</b>
    </div>
);

const TemperamentCorner = ({ panel }: TunerPanelSectionProps): ReactElement => {
    const { state, scaleImport } = panel;
    const { setInputElement, importError, openFilePicker, handleFileChange } = scaleImport;
    const scaleName = state.scaleName || '12-TET';
    return (
        <section aria-label="Temperament" className="text-right">
            <h2 className="text-[13px] leading-[18px] text-text-primary">Temperament</h2>
            <p
                className="max-w-[300px] truncate text-[22px] [font-weight:var(--weight-large)] leading-[28px] text-text-primary"
                title={state.scaleName || undefined}
            >
                {scaleName}
            </p>
            <input
                ref={setInputElement}
                type="file"
                accept=".scl,.tun"
                className="hidden"
                onChange={handleFileChange}
            />
            <div className="mt-[10px]">
                <Button variant="default" size="panel" type="button" onClick={openFilePicker}>
                    Import scale
                </Button>
            </div>
            {importError ? (
                <p
                    role="alert"
                    className="mt-[7px] ml-auto max-w-[216px] line-clamp-2 text-[11px] leading-[14px] text-state-danger"
                >
                    {importError}
                </p>
            ) : (
                <p className="mt-[7px] whitespace-nowrap text-[11px] leading-[14px] text-text-tertiary">.scl or .tun</p>
            )}
        </section>
    );
};

export const TunerStage = ({ panel }: TunerPanelSectionProps): ReactElement => {
    const { state, pitch } = panel;
    const { reliable, alpha } = pitch;
    let displayComponent: ReactElement;
    if (state.mode === 'needle') {
        displayComponent = (
            <NeedleDisplay
                cents={state.cents}
                active={reliable}
                confidence={alpha}
                noteName={state.noteName}
                octave={state.octave}
                frequency={state.frequency}
                confidenceText={pitch.confidenceText}
            />
        );
    } else if (state.mode === 'strobe') {
        displayComponent = (
            <StrobeDisplay
                cents={state.cents}
                active={reliable}
                confidence={alpha}
                noteName={state.noteName}
                octave={state.octave}
                frequency={state.frequency}
                confidenceText={pitch.confidenceText}
            />
        );
    } else {
        displayComponent = (
            <PolyDisplay
                strings={state.polyStrings}
                cents={state.cents}
                active={reliable}
                noteName={state.noteName}
                octave={state.octave}
                frequency={state.frequency}
                confidenceText={pitch.confidenceText}
                isDesktop={isDesktopRuntime()}
            />
        );
    }

    return (
        <div className="relative mx-auto my-auto flex w-full max-w-[1168px] flex-col gap-3 @[760px]:block @[760px]:aspect-[2/1]">
            <div className="relative order-2 aspect-[2/1] w-full overflow-hidden [border-radius:50%_50%_5px_5px/100%_100%_5px_5px] bg-screen shadow-(--shadow-screen) @[760px]:order-none @[760px]:absolute @[760px]:inset-0">
                {displayComponent}
            </div>
            <div className="order-1 flex flex-wrap items-start justify-between gap-4 @[760px]:contents">
                <div className="flex flex-col gap-[26px] @[760px]:absolute @[760px]:top-0 @[760px]:left-0 @[760px]:z-10">
                    <ConcertACorner panel={panel} />
                    <ZonesLegend />
                </div>
                <div className="@[760px]:absolute @[760px]:top-0 @[760px]:right-0 @[760px]:z-10">
                    <TemperamentCorner panel={panel} />
                </div>
            </div>
        </div>
    );
};
