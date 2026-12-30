import { type AppAction } from '#/utils/handlerContract';

import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';
import { selectAutomationWritePassRegion } from '../../services/selectAutomationWritePassRegion';
import { spliceAutomationWritePassPoints } from '../../services/spliceAutomationWritePassPoints';

import { isRestorableAutomationPointSet } from './validateRangeWriteSessionEntries';

type Insertion = Extract<
    Extract<AppAction, { type: 'insertAutomationLanePoints' }>['payload']['insertion'],
    { kind: 'recorded-pass-region' }
>;

export function planAutomationWritePassInsertion(
    before: AutomationPoint[],
    insertion: Insertion,
    editId: string,
    comp: { before: AutomationWritePassComp; baseValue: number }
) {
    const source = comp.before.passes.find((pass) => pass.id === insertion.passId);
    if (!source || insertion.startBeat < source.startBeat || insertion.endBeat > source.endBeat) {
        return null;
    }
    const after = spliceAutomationWritePassPoints({
        points: before,
        source: source.points,
        startBeat: insertion.startBeat,
        endBeat: insertion.endBeat,
        baseValue: comp.baseValue,
        pointId: (index) => `auto-point-${editId}-${index}`,
    });
    const occupied = new Set(before.flatMap((point) => (point.id === undefined ? [] : [point.id])));
    if (
        !after ||
        !isRestorableAutomationPointSet(after) ||
        after.some((point) => point.id?.startsWith(`auto-point-${editId}-`) && occupied.has(point.id))
    ) {
        return null;
    }
    const retained = new Set(after);
    const original = new Set(before);
    const selected = selectAutomationWritePassRegion(
        {
            ...comp.before,
            editId,
            editPoints: after.filter((point) => !original.has(point)),
        },
        {
            passId: source.id,
            startBeat: insertion.startBeat,
            endBeat: insertion.endBeat,
        }
    );
    const changed = [
        ...before.filter((point) => !retained.has(point)),
        ...after.filter((point) => !original.has(point)),
    ];
    return {
        after,
        changedBeats: [...new Set(changed.map((point) => point.beat))],
        changedPointIds: changed.flatMap((point) => (point.id === undefined ? [] : [point.id])),
        comp: { before: comp.before, after: selected, baseValue: comp.baseValue },
    };
}
