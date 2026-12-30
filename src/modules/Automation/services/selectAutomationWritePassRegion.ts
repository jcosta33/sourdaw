import { type AutomationWritePassComp } from '../models/Automation';

type Region = AutomationWritePassComp['selection'][number];

export function selectAutomationWritePassRegion(
    comp: AutomationWritePassComp,
    region: Region
): AutomationWritePassComp {
    const selection: Region[] = [];
    for (const selected of comp.selection) {
        if (selected.endBeat <= region.startBeat || selected.startBeat >= region.endBeat) {
            selection.push(selected);
            continue;
        }
        if (selected.startBeat < region.startBeat) {
            selection.push({ ...selected, endBeat: region.startBeat });
        }
        if (selected.endBeat > region.endBeat) {
            selection.push({ ...selected, startBeat: region.endBeat });
        }
    }
    selection.push(region);
    selection.sort((left, right) => left.startBeat - right.startBeat);
    return { editId: comp.editId, editPoints: comp.editPoints, passes: comp.passes, selection };
}
