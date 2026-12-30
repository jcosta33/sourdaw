import { commitUndoEntry, createUndoEntry } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';

export type RecordingLaneEdit = {
    laneId: string;
    beforePoints: AutomationPoint[];
    afterPoints: AutomationPoint[];
    comp?: { before: AutomationWritePassComp | null; after: AutomationWritePassComp | null };
};
type Restore = Extract<AppAction, { type: 'restoreAutomationLanePoints' }>;

function hasRecordingChange({ beforePoints, afterPoints, comp }: RecordingLaneEdit): boolean {
    return !valuesEqual(beforePoints, afterPoints) || !valuesEqual(comp?.before, comp?.after);
}

export function commitRecordingLaneHistory(laneEdits: RecordingLaneEdit[]): void {
    if (laneEdits.length === 0) {
        return;
    }
    const groupId = `record-automation-${crypto.randomUUID()}`;
    for (const edit of laneEdits) {
        if (!hasRecordingChange(edit)) {
            continue;
        }
        const { laneId, beforePoints, afterPoints, comp } = edit;
        const action: Restore = {
            type: 'restoreAutomationLanePoints',
            payload: { laneId, points: afterPoints, expectedPoints: beforePoints },
        };
        const inverse: Restore = {
            type: 'restoreAutomationLanePoints',
            payload: { laneId, points: beforePoints, expectedPoints: afterPoints },
        };
        if (comp !== undefined) {
            action.payload.comp = { expected: comp.before, replacement: comp.after };
            inverse.payload.comp = { expected: comp.after, replacement: comp.before };
        }
        const entry = createUndoEntry('Record Automation', action, inverse);
        entry.groupId = groupId;
        entry.groupLabel = 'Record Automation';
        commitUndoEntry(entry);
    }
}
