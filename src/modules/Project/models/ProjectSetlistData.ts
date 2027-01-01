export type ProjectSetlistItem = {
    id: string;
    name: string;
    projectPath: string | null;
    bpm: number | null;
    timeSignature: { numerator: number; denominator: number } | null;
    estimatedDuration: number;
    notes: string;
    programChange: { channel: number; program: number } | null;
    color: string;
    autoStop: boolean;
    gapSeconds: number;
    markers: Array<{ beatOffset: number; name: string }>;
};

/** Durable half of Setlist's `SetlistState` — see `ProjectData.setlist`. */
export type ProjectSetlistState = {
    name: string;
    items: ProjectSetlistItem[];
    autoAdvance: boolean;
    countInBars: number;
};
