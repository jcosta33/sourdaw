import { useRef } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';

import {
    type ArpStep,
    clampArpPatternLength,
    createDefaultPattern,
    decodeArpPatternParams,
} from '../../models/ArpPattern';
import { namingYeastDevice } from '../../models/YeastDeviceAddress';
import { getActiveYeastDeviceId, type YeastState } from '../../stores/yeastStore';
import { readYeastDeviceRack } from '../../useCases/readYeastDeviceRack';

/**
 * How soon after a stroke ends the NEXT stroke may coalesce into the same undo
 * group — two strokes in quick succession read as one paint move; a stroke
 * minutes later must not merge into a stale group. Same window the knobs and
 * the mixer strip use.
 */
const STEP_STROKE_COALESCE_WINDOW_MS = 500;

/**
 * The step-pattern gesture and write owner.
 *
 * Stroke coalescing state: the open stroke's dispatch count plus when the
 * previous stroke settled. Every cell of one stroke joins the stroke's own
 * group; a NEW stroke joins it only when it starts within the coalescing
 * window — otherwise it starts a fresh group, so a correction minutes later
 * never merges with (and gets reverted by the undo of) a stale move.
 *
 * Dispatches serialize so a stroke's cells land in paint order and each
 * payload is built from the pattern the previous write just left behind.
 */
function useYeastArpPatternActions(arpId: string | undefined) {
    const strokeDispatchCountRef = useRef(0);
    const lastStrokeSettleTimeRef = useRef(0);
    const pendingPatternDispatchRef = useRef<Promise<void>>(Promise.resolve());

    const commitPattern = (
        buildSteps: (live: readonly ArpStep[]) => readonly ArpStep[],
        withinStroke: boolean
    ): void => {
        if (arpId === undefined) {
            return;
        }
        let coalesceWithPrevious = false;
        if (withinStroke) {
            if (strokeDispatchCountRef.current > 0) {
                coalesceWithPrevious = true;
            } else if (performance.now() - lastStrokeSettleTimeRef.current <= STEP_STROKE_COALESCE_WINDOW_MS) {
                coalesceWithPrevious = true;
                lastStrokeSettleTimeRef.current = 0;
            }
            strokeDispatchCountRef.current += 1;
        }
        // The edit names the device on screen when the cell is touched, not whichever device is pinned once the
        // queue reaches it.
        const deviceId = getActiveYeastDeviceId();
        pendingPatternDispatchRef.current = pendingPatternDispatchRef.current
            .catch((error: unknown) => {
                logger.warn('Yeast arp pattern dispatch chain recovered from a failed write', error);
            })
            .then(() => {
                // Payload and guard both read LIVE truth at execute time — not
                // the render-scoped steps, which a fast stroke would stale.
                // The guard equals the pre-write pattern, so a peer's write
                // that lands first conflicts instead of being overwritten.
                const live = decodeArpPatternParams(
                    readYeastDeviceRack(deviceId)?.processors.find((candidate) => candidate.id === arpId)?.params
                );
                return executeUserAppAction(
                    {
                        type: 'setYeastArpPattern',
                        payload: namingYeastDevice(
                            { processorId: arpId, steps: [...buildSteps(live)], expectedSteps: live },
                            deviceId
                        ),
                    },
                    coalesceWithPrevious ? { coalesceWithPrevious: true } : undefined
                );
            });
    };

    return {
        onStrokeStart: () => {
            strokeDispatchCountRef.current = 0;
        },
        onStrokeEnd: () => {
            lastStrokeSettleTimeRef.current = performance.now();
        },
        onStepChange: (index: number, step: ArpStep, source?: { stroke: boolean }) => {
            // A cell reached through a paint stroke coalesces; a discrete
            // toggle, cycle or badge edit is its own single-dispatch undo unit.
            commitPattern((live) => {
                const next = [...live];
                next[index] = step;
                return next;
            }, source?.stroke === true);
        },
        onLengthChange: (length: number) => {
            const nextLength = clampArpPatternLength(length);
            const resize = (live: readonly ArpStep[]): readonly ArpStep[] => {
                if (nextLength > live.length) {
                    return [...live, ...createDefaultPattern(nextLength - live.length)];
                }
                return live.slice(0, nextLength);
            };
            commitPattern(resize, false);
        },
    };
}

export function useYeastArpPattern(state: YeastState) {
    const arp = state.processors.find((processor) => processor.type === 'arpeggiator');
    const steps = decodeArpPatternParams(arp?.params);
    const actions = useYeastArpPatternActions(arp?.id);

    return {
        arp,
        steps,
        ...actions,
    };
}
