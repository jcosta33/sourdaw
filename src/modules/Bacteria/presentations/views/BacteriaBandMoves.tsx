import { type ReactElement } from 'react';

import { X } from 'lucide-react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';

import { bacteriaModBandTarget, bacteriaModSourceLabel } from '../../models/BacteriaModulationIds';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { BacteriaPickOne } from '../components/BacteriaPickOne';
import { routesFullReason } from '../helpers/routesFullReason';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';
import { useRowFocusKeep } from '../hooks/useRowFocusKeep';

const ROUTING_CHOICES = [
    { value: 'serial', label: 'Serial' },
    { value: 'parallel', label: 'Parallel' },
    { value: 'mid-side', label: 'Mid/side' },
] as const;

type Move = {
    /** The row's place in the patch's whole table. */
    index: number;
    key: string;
    source: string;
    target: string;
    depth: string;
};

function formatDepth(amount: number): string {
    const percent = Math.round(amount * 100);
    if (percent === 0) {
        return '0%';
    }
    return `${percent > 0 ? '+' : '−'}${Math.abs(percent)}%`;
}

function movesOfBand(assignments: readonly BacteriaModAssignment[], band: number): Move[] {
    const moves: Move[] = [];
    const seen = new Map<string, number>();
    for (const [index, { sourceId, targetParam, amount }] of assignments.entries()) {
        const target = bacteriaModBandTarget(targetParam);
        if (target?.band !== band) {
            continue;
        }
        const route = `${sourceId}:${targetParam}`;
        const occurrence = seen.get(route) ?? 0;
        seen.set(route, occurrence + 1);
        moves.push({
            index,
            key: `${route}:${occurrence}`,
            source: bacteriaModSourceLabel(sourceId),
            target: target.name,
            depth: formatDepth(amount),
        });
    }
    return moves;
}

type BandMovesProps = { panel: BacteriaPanelModel; onAdd: (targetParam: string) => void };

/** The routes that move the chosen band, each with its remove key. */
export const BacteriaBandMoves = ({ panel, onAdd }: BandMovesProps): ReactElement => {
    const band = panel.state.activeBand;
    const moves = movesOfBand(panel.state.patch.modAssignments, band);
    const { listRef, afterRef, rowKeyHandlers, press } = useRowFocusKeep(moves.length);
    const fullReason = routesFullReason(panel.state.patch.modAssignments.length);

    const add = (): void => {
        if (fullReason !== null) {
            return;
        }
        const family = panel.moduleMeta.id === 'filter' ? 'filterCutoff' : 'drive';
        onAdd(`band${band}_${family}`);
    };

    return (
        <div className="flex min-h-0 flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-medium text-text-primary">Moving band {band + 1}</h2>
                {/* A key that is off stays focusable, so that its reason can be read. */}
                <DeviceControlReason reason={fullReason}>
                    {(reasonId) => (
                        <div className="flex">
                            <Button
                                ref={afterRef}
                                type="button"
                                size="panel"
                                aria-disabled={fullReason !== null || undefined}
                                aria-describedby={reasonId}
                                onClick={add}
                            >
                                <span className={fullReason === null ? undefined : 'opacity-50'}>Add</span>
                            </Button>
                        </div>
                    )}
                </DeviceControlReason>
            </div>
            {moves.length === 0 ? (
                <p className="text-[11px] text-text-tertiary">Nothing yet</p>
            ) : (
                <ul
                    ref={listRef}
                    aria-label={`Moving band ${band + 1}`}
                    className="flex max-h-[100px] flex-col gap-0.5 overflow-y-auto"
                >
                    {moves.map((move, row) => (
                        <li
                            key={move.key}
                            className="relative flex h-7 shrink-0 items-center gap-2 rounded-[3px] bg-choice-fill-hover pl-2.5 text-xs before:absolute before:top-[7px] before:left-0 before:h-3.5 before:w-[3px] before:rounded-[1px] before:bg-(--color-part-pink) forced-colors:before:bg-[CanvasText]"
                        >
                            <span>
                                {move.source} <span className="text-text-tertiary">to</span> {move.target}
                            </span>
                            <span className="ml-auto tabular-nums">{move.depth}</span>
                            <Button
                                type="button"
                                variant="bare"
                                size="bare"
                                aria-label={`Remove ${move.source} from Band ${band + 1} ${move.target}, ${move.depth}`}
                                className="size-7 shrink-0 text-text-tertiary hover:text-text-primary focus-visible:daw-forced-focus"
                                {...rowKeyHandlers(row)}
                                onClick={() => {
                                    press(row);
                                    panel.removeModAssignment(move.index);
                                }}
                            >
                                <X aria-hidden className="size-3" />
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

/** The chosen band's own routing, which is saved but not heard yet. */
export const BacteriaBandRouting = ({ panel }: { panel: BacteriaPanelModel }): ReactElement | null => {
    const bandIndex = panel.state.activeBand;
    const band = panel.state.patch.bands[bandIndex];
    const name = `Band ${bandIndex + 1} routing`;

    if (!band) {
        return null;
    }

    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[11px] text-text-tertiary">
                {name}
                <DawInfoTip about={name}>Doesn't change the sound yet.</DawInfoTip>
            </span>
            {/* A column, so the keys fill the box rather than centring in it at their own width. */}
            <div className="flex w-[226px] flex-col">
                <BacteriaPickOne
                    name={name}
                    options={ROUTING_CHOICES}
                    chosen={band.routingMode}
                    onChoose={(mode) => panel.setBandRoutingMode(bandIndex, mode)}
                />
            </div>
        </div>
    );
};
