import { type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DecayEqPoint } from '../components/DecayEqPoint';
import { DecayScreenPicture } from '../components/DecayScreenPicture';
import {
    DECAY_SCREEN_FULL_WIDTH,
    decayPlot,
    decayPoints,
    formatDecaySeconds,
    measuredDecaySeconds,
    topCurve,
    type DecayScreenContent,
} from '../components/decayScreenGeometry';

import { type ProofChamberPanelModel } from './useProofChamberPanel';

type SectionProps = { panel: ProofChamberPanelModel };

const READOUT_BANDS = [
    { label: '100 Hz', hz: 100 },
    { label: '1 kHz', hz: 1000 },
    { label: '8 kHz', hz: 8000 },
];

function decayReadouts(tail: DecayScreenContent): { label: string; value: string }[] {
    if (tail.kind === 'reverse') {
        return [{ label: 'Length', value: formatDecaySeconds(tail.seconds) }];
    }
    if (tail.kind !== 'decays' && tail.kind !== 'freeze') {
        return [];
    }
    return READOUT_BANDS.map(({ label, hz }) => {
        const seconds = measuredDecaySeconds(tail, hz);
        return { label, value: seconds === null ? 'Holds' : formatDecaySeconds(seconds) };
    });
}

export const ProofChamberDecayTimes = ({ panel }: SectionProps): ReactElement => {
    const readouts = decayReadouts(panel.tail);
    return (
        <div className="flex flex-wrap items-baseline gap-x-[22px] text-[11px] text-text-tertiary">
            {readouts.length > 0 && panel.tail.kind !== 'reverse' ? <b className="font-semibold">Decay time</b> : null}
            {readouts.map(({ label, value }) => (
                <span key={label}>
                    {label}
                    <span className="ml-[7px] text-xs text-text-primary tabular-nums">{value}</span>
                </span>
            ))}
        </div>
    );
};

function screenTitle(tail: DecayScreenContent): string {
    if (tail.kind === 'reverse') {
        return 'Played backwards, seconds';
    }
    if (tail.kind === 'freeze') {
        return 'Frozen: the tail holds';
    }
    if (tail.kind === 'failed') {
        return 'The decay could not be measured';
    }
    if (tail.kind === 'waiting') {
        return 'Measuring the decay';
    }
    const isOver = tail.bands.some((band) => (band.secondsToDrop?.[60] ?? 0) > 60);
    return isOver ? 'Over 60 seconds' : 'Seconds until the tail is 60 dB down';
}

/** The screen's own width, so the tail is drawn at that size instead of being stretched to it. */
function useScreenWidth(): [RefObject<HTMLDivElement | null>, number] {
    const ref = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(DECAY_SCREEN_FULL_WIDTH);
    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) {
            return undefined;
        }
        const measure = (): void => setWidth(element.clientWidth || DECAY_SCREEN_FULL_WIDTH);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    return [ref, width];
}

/** Stands for the six points where there are none, so the keyboard still reaches the reason. */
const UnavailableDecayEq = ({ reason }: { reason: string | null }): ReactElement => (
    <div className="absolute inset-0">
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <button
                    type="button"
                    aria-label="Decay EQ"
                    aria-disabled="true"
                    aria-describedby={reasonId}
                    className="block h-[276px] w-full rounded-[4px] focus:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-hidden focus-visible:ring-inset"
                />
            )}
        </DeviceControlReason>
    </div>
);

export const ProofChamberTailSection = ({ panel }: SectionProps): ReactElement => {
    const { tail } = panel;
    const reason = panel.decayEqGate.explanation;
    const [screenRef, width] = useScreenWidth();
    const plot = decayPlot(width, tail);
    const hasPoints = tail.kind !== 'reverse' && tail.kind !== 'freeze';
    const points = hasPoints ? decayPoints(plot, topCurve(tail, plot), panel.decayEqBandValues) : [];

    return (
        <section aria-label="Tail view" className="mt-3 min-w-0">
            <div
                ref={screenRef}
                className={cn(
                    'daw-screen relative h-[276px] min-w-0 overflow-hidden rounded-[4px] [--color-screen:var(--color-card-floor)]',
                    FORCED_EDGE_CLASS_NAME
                )}
            >
                <DecayScreenPicture plot={plot} content={tail} points={points} />
                <div className="pointer-events-none absolute top-[9px] right-[56px] left-[44px] flex justify-between gap-3 text-[11px] leading-[14px] font-medium text-text-secondary">
                    <span role="status">{screenTitle(tail)}</span>
                    {tail.kind === 'decays' && width >= 600 ? <span>Lines every 10 dB</span> : null}
                </div>
                {points.map((point, index) => (
                    <DecayEqPoint
                        key={point.label}
                        label={point.label}
                        value={point.value}
                        x={point.x}
                        y={point.y}
                        reason={reason}
                        onChange={(value) => panel.changeDecayEqBand(index, value)}
                        onDragStart={() => panel.startDecayEqDrag(index, point.label)}
                    />
                ))}
                {hasPoints ? null : <UnavailableDecayEq reason={reason} />}
            </div>
        </section>
    );
};
