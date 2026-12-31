import { type ReactElement } from 'react';

import { type BacteriaCrossoverMode, type BacteriaRoutingMode } from '../../models/BacteriaPatch';
import { BacteriaPickOne } from '../components/BacteriaPickOne';
import { formatLevel } from '../helpers/signalPathLayout';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

const ROUTINGS: readonly { value: BacteriaRoutingMode; label: string }[] = [
    { value: 'serial', label: 'Serial' },
    { value: 'parallel', label: 'Parallel' },
    { value: 'mid-side', label: 'Mid/side' },
];

const BAND_COUNTS = [1, 2, 3, 4, 5, 6].map((count) => ({ value: count, label: String(count) }));

/** Saved as the place in this list. */
const SLOPES = ['12', '24', '36', '48'].map((label, value) => ({ value, label }));

const CROSSOVER_TYPES: readonly { value: BacteriaCrossoverMode; label: string }[] = [
    { value: 'lr4', label: 'LR4' },
    { value: 'linear-phase', label: 'Linear' },
];

/** Why the crossover's slope and type do nothing, or null while they do something. */
function crossoverReason(routing: BacteriaRoutingMode, bandCount: number): string | null {
    if (routing !== 'parallel') {
        return 'Used in Parallel only';
    }
    return bandCount < 2 ? 'Needs two bands' : null;
}

const RowLabel = ({ children }: { children: string }): ReactElement => (
    <span aria-hidden="true" className="text-[11px] leading-[14px] text-text-tertiary">
        {children}
    </span>
);

const Readings = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => {
    const { inputDb, outputDb, latency } = panel.state;

    return (
        <p className="ml-auto flex flex-wrap gap-x-4 text-[11px] leading-[14px] text-text-tertiary tabular-nums">
            <span>In {formatLevel(inputDb)}</span>
            <span>Out {formatLevel(outputDb)}</span>
            <span>
                Latency {latency} {latency === 1 ? 'sample' : 'samples'}
            </span>
        </p>
    );
};

/** How the signal is split, over the path it shapes, and what goes in and comes out. */
export const BacteriaSplitRow = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => {
    const { patch, activeBand } = panel.state;
    const reason = crossoverReason(patch.globalRouting, patch.bandCount);

    const chooseBandCount = (count: number): void => {
        panel.choose({ key: 'bandCount', value: count });
        if (activeBand >= count) {
            panel.setActiveBand(count - 1);
        }
    };

    return (
        <div className="flex flex-wrap items-center gap-x-[34px] gap-y-2">
            {/* A column, so the keys fill the box rather than centring in it at their own width. */}
            <div className="flex w-[226px] shrink-0 flex-col">
                <BacteriaPickOne
                    name="Routing"
                    options={ROUTINGS}
                    chosen={patch.globalRouting}
                    onChoose={(value) => panel.choose({ key: 'globalRouting', value })}
                />
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
                <RowLabel>Bands</RowLabel>
                <BacteriaPickOne
                    name="Bands"
                    options={BAND_COUNTS}
                    chosen={patch.bandCount}
                    onChoose={chooseBandCount}
                />
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex shrink-0 items-center gap-2.5">
                    <RowLabel>Slope</RowLabel>
                    <BacteriaPickOne
                        name="Slope"
                        options={SLOPES}
                        chosen={patch.crossoverSlope}
                        onChoose={(value) => panel.choose({ key: 'crossoverSlope', value })}
                        reason={reason}
                    />
                </div>
                <div className="flex shrink-0">
                    <BacteriaPickOne
                        name="Crossover type"
                        options={CROSSOVER_TYPES}
                        chosen={patch.crossoverMode}
                        onChoose={(value) => panel.choose({ key: 'crossoverMode', value })}
                        reason={reason}
                    />
                </div>
            </div>
            <Readings panel={panel} />
        </div>
    );
};
