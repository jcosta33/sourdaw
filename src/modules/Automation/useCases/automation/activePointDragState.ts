export type ActiveAutomationPointDrag = {
    laneId: string;
    pointId: string | undefined;
    origBeat: number;
    origValue: number;
    currentBeat: number;
    currentValue: number;
};

export const activePointDrags = new Map<string, ActiveAutomationPointDrag>();
