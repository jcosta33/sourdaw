import { type ChangeEvent, type PointerEvent as ReactPointerEvent, type ReactElement, useEffect, useRef } from 'react';

import { Trash2 } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Modulator, type ModulatorMapping } from '../../models/Modulator';
import { beginMappingAmountDrag } from '../../useCases/modulation/beginMappingAmountDrag';
import { endMappingAmountDrag } from '../../useCases/modulation/endMappingAmountDrag';
import { isMappingAmountDragActive } from '../../useCases/modulation/isMappingAmountDragActive';
import { paintMappingAmountDrag } from '../../useCases/modulation/paintMappingAmountDrag';
import { type MappingTarget } from '../../useCases/modulation/removeMapping';

import { KIND_LABELS, type DestinationLabel } from './modulationMatrixDestinations';

type MappingRowProps = {
    modulator: Modulator;
    mapping: ModulatorMapping;
    destination: DestinationLabel | null;
};

/**
 * End one mapping's amount-drag gesture from the window, not from the input's
 * own pointerup: a pointerup landing outside the input (window focus lost
 * mid-drag, an overlay swallowing it) never fires the input's React handlers,
 * and the per-frame flush would keep committing the partial amount with no
 * undo entry. This is the slider-drag counterpart of `startMouseDrag`'s
 * window-level mouseup contract: listeners are attached at begin, removed on
 * the first end, and the returned teardown runs the same end path so an
 * owning row can close the gesture on unmount. Idempotent.
 *
 * The window fires pointerup once PER POINTER, so only the pointer that began
 * this gesture may end it — with two concurrent drags, one gesture's lift must
 * not end the other. The returned teardown bypasses the filter (an owning
 * row's unmount or a replacement begin ends the gesture unconditionally).
 */
function startAmountDragEndWatch(modulatorId: string, target: MappingTarget, pointerId: number): () => void {
    let ended = false;
    const handleUp = (event: PointerEvent): void => {
        if (event.pointerId !== pointerId) {
            return;
        }
        end();
    };
    const end = (): void => {
        if (ended) {
            return;
        }
        ended = true;
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
        endMappingAmountDrag(modulatorId, target);
    };

    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return end;
}

function targetFor(mapping: ModulatorMapping): MappingTarget {
    return {
        targetTrackId: mapping.targetTrackId,
        targetDeviceId: mapping.targetDeviceId,
        targetParamId: mapping.targetParamId,
    };
}

function sourceLabelFor(modulator: Modulator): string {
    return `${modulator.name} · ${KIND_LABELS[modulator.kind]}`;
}

function destinationLabelFor(mapping: ModulatorMapping, destination: DestinationLabel | null): string {
    if (destination !== null) {
        return `${destination.trackName} · ${destination.deviceName} · ${destination.paramName}`;
    }
    return `${mapping.targetTrackId} · ${mapping.targetDeviceId} · ${mapping.targetParamId} (unresolved)`;
}

function MappingAmountControl({
    modulator,
    mapping,
    sourceLabel,
    destinationLabel,
}: {
    modulator: Modulator;
    mapping: ModulatorMapping;
    sourceLabel: string;
    destinationLabel: string;
}): ReactElement {
    const amountDragEndRef = useRef<(() => void) | null>(null);
    const target = targetFor(mapping);

    // Closes a still-live drag if this row unmounts before pointerup does —
    // the rAF flush has already committed the partial amount, so the undo
    // entry must be pushed here, not left for the next begin on this mapping.
    // Same ref-held teardown contract as AutomationLaneRow's activeDragCancelRef.
    useEffect(() => {
        return () => {
            amountDragEndRef.current?.();
        };
    }, []);

    const handleAmountPointerDown = (event: ReactPointerEvent<HTMLInputElement>): void => {
        // A second pointer pressing this same slider replaces the gesture: the
        // old watch must be torn down first (running its end path, which
        // commits the replaced gesture with its undo entry) or its stray
        // pointerup would end the new gesture's session.
        amountDragEndRef.current?.();
        beginMappingAmountDrag(modulator.id, target);
        amountDragEndRef.current = startAmountDragEndWatch(modulator.id, target, event.pointerId);
    };

    const handleAmountChange = (event: ChangeEvent<HTMLInputElement>): void => {
        const next = Number.parseFloat(event.target.value);
        if (!Number.isFinite(next)) {
            return;
        }
        if (isMappingAmountDragActive(modulator.id, target)) {
            paintMappingAmountDrag(modulator.id, target, next);
            return;
        }
        beginMappingAmountDrag(modulator.id, target);
        paintMappingAmountDrag(modulator.id, target, next);
        endMappingAmountDrag(modulator.id, target);
    };

    return (
        <td className="px-3 py-1.5">
            <Row gap={2}>
                <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.01}
                    value={mapping.amount}
                    onChange={handleAmountChange}
                    onPointerDown={handleAmountPointerDown}
                    className="w-28 accent-[var(--color-accent-cyan)]"
                    aria-label={`Amount for ${sourceLabel} to ${destinationLabel}`}
                />
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                    {mapping.amount.toFixed(2)}
                </span>
            </Row>
        </td>
    );
}

export const MappingRow = ({ modulator, mapping, destination }: MappingRowProps): ReactElement => {
    const sourceLabel = sourceLabelFor(modulator);
    const destinationLabel = destinationLabelFor(mapping, destination);

    return (
        <tr className="border-b border-border-hairline">
            <td className="px-3 py-1.5 text-[11px] text-foreground">{sourceLabel}</td>
            <td className="px-3 py-1.5 text-[11px] text-foreground">{destinationLabel}</td>
            <MappingAmountControl
                modulator={modulator}
                mapping={mapping}
                sourceLabel={sourceLabel}
                destinationLabel={destinationLabel}
            />
            <td className="px-3 py-1.5 text-right">
                <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => {
                        void executeUserAppAction({
                            type: 'removeMapping',
                            payload: {
                                modulatorId: modulator.id,
                                target: {
                                    targetTrackId: mapping.targetTrackId,
                                    targetDeviceId: mapping.targetDeviceId,
                                    targetParamId: mapping.targetParamId,
                                },
                            },
                        });
                    }}
                    aria-label="Remove mapping"
                >
                    <Trash2 className="size-3.5" />
                </Button>
            </td>
        </tr>
    );
};
