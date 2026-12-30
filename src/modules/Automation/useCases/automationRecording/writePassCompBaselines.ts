import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';

type CapturedSegment = {
    beforePoints: AutomationPoint[];
    afterPoints: AutomationPoint[];
    beforeComp: AutomationWritePassComp | null;
    afterComp: AutomationWritePassComp;
};

export const writePassCompBaselines = new Map<string, CapturedSegment>();
