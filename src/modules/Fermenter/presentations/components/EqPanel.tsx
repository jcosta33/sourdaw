import { type ReactElement, useEffect, useRef, useState } from 'react';

import { EQCurve } from '#/components/daw/visualizers/EQCurve';

const DEFAULT_EQ_WIDTH = 280;

const EQ_PARAM_MAP: Record<string, string> = {
    'eq-low-gain': 'eqLowGain',
    'eq-low-freq': 'eqLowFreq',
    'eq-low-q': 'eqLowQ',
    'eq-mid-gain': 'eqMidGain',
    'eq-mid-freq': 'eqMidFreq',
    'eq-mid-q': 'eqMidQ',
    'eq-high-gain': 'eqHighGain',
    'eq-high-freq': 'eqHighFreq',
    'eq-high-q': 'eqHighQ',
};

type EqBandId = 'low' | 'mid' | 'high';

type EqPanelProps = {
    lowGain: number;
    lowFreq: number;
    lowQ: number;
    midGain: number;
    midFreq: number;
    midQ: number;
    highGain: number;
    highFreq: number;
    highQ: number;
    onParam: (key: string, value: number) => void;
};

const formatEqFreq = (hz: number): string => (hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`);

const formatEqGain = (gain: number): string => {
    if (Math.abs(gain) < 0.05) {
        return '0.0 dB';
    }
    return gain > 0 ? `+${gain.toFixed(1)} dB` : `${gain.toFixed(1)} dB`;
};

type EqBandRow = { id: EqBandId; label: string; color: string; freq: number; gain: number; q: number };

const EqBandReadout = ({ band, isActive }: { band: EqBandRow; isActive: boolean }): ReactElement => (
    <div
        data-testid={`eq-band-readout-${band.id}`}
        data-active={isActive ? 'true' : undefined}
        className={`rounded border px-2 py-1 ${isActive ? 'border-border bg-surface-raised ring-1 ring-border' : 'border-border/40 bg-bg-well/60'}`}
    >
        <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
                <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: band.color }} />
                <span
                    className={`text-[11px] ${isActive ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground'}`}
                >
                    {band.label}
                </span>
            </div>
            <span className="text-[11px] font-mono tabular-nums text-foreground">{formatEqGain(band.gain)}</span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-muted-foreground">
            <span className="text-foreground">{formatEqFreq(band.freq)}</span>
            <span>{`Q ${band.q.toFixed(1)}`}</span>
        </div>
    </div>
);

export const EqPanel = ({
    lowGain,
    lowFreq,
    lowQ,
    midGain,
    midFreq,
    midQ,
    highGain,
    highFreq,
    highQ,
    onParam,
}: EqPanelProps): ReactElement => {
    const graphRef = useRef<HTMLDivElement>(null);
    const [graphWidth, setGraphWidth] = useState(DEFAULT_EQ_WIDTH);
    const [activeBand, setActiveBand] = useState<EqBandId | null>(null);

    useEffect(() => {
        const graph = graphRef.current;
        if (!graph) {
            return undefined;
        }
        const initialWidth = Math.floor(graph.getBoundingClientRect().width);
        if (initialWidth > 0) {
            setGraphWidth(initialWidth);
        }
        const observer = new ResizeObserver(([entry]) => {
            const width = Math.floor(entry?.contentRect.width ?? 0);
            if (width > 0) {
                setGraphWidth(width);
            }
        });
        observer.observe(graph);
        return () => observer.disconnect();
    }, []);

    const bandRows: EqBandRow[] = [
        { id: 'low', label: 'Low', color: 'var(--color-accent-orange)', freq: lowFreq, gain: lowGain, q: lowQ },
        { id: 'mid', label: 'Mid', color: 'var(--color-accent-cyan)', freq: midFreq, gain: midGain, q: midQ },
        { id: 'high', label: 'High', color: 'var(--color-accent-lavender)', freq: highFreq, gain: highGain, q: highQ },
    ];

    return (
        <div className="flex w-full flex-wrap items-start gap-3">
            <div ref={graphRef} className="min-w-[260px] flex-1 overflow-hidden rounded-md">
                <EQCurve
                    lowGain={lowGain}
                    lowFreq={lowFreq}
                    lowQ={lowQ}
                    midGain={midGain}
                    midFreq={midFreq}
                    midQ={midQ}
                    highGain={highGain}
                    highFreq={highFreq}
                    highQ={highQ}
                    width={graphWidth}
                    height={140}
                    onActiveBandChange={setActiveBand}
                    onParamChange={(id, v) => {
                        const key = EQ_PARAM_MAP[id];
                        if (key) {
                            onParam(key, v);
                        }
                    }}
                />
            </div>
            <div className="flex w-[172px] shrink-0 flex-col gap-1.5">
                {bandRows.map((band) => (
                    <EqBandReadout key={band.id} band={band} isActive={activeBand === band.id} />
                ))}
            </div>
        </div>
    );
};
