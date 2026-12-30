import { createStore } from '#/infra/store/createStore';

export type SetlistItem = {
    id: string;
    name: string;
    /** Project file path to load (null = stays in current project) */
    projectPath: string | null;
    /** BPM for this item (null = use project tempo) */
    bpm: number | null;
    timeSignature: { numerator: number; denominator: number } | null;
    /** Duration in seconds (estimated, for display) */
    estimatedDuration: number;
    notes: string;
    /** MIDI program change to send on item start */
    programChange: { channel: number; program: number } | null;
    color: string;
    autoStop: boolean;
    gapSeconds: number;
    markers: Array<{ beatOffset: number; name: string }>;
};

export type SetlistState = {
    name: string;
    items: SetlistItem[];
    currentIndex: number;
    autoAdvance: boolean;
    countInBars: number;
};

export const setlistStore = createStore<SetlistState>({
    initialData: {
        name: 'Untitled Setlist',
        items: [],
        currentIndex: 0,
        autoAdvance: false,
        countInBars: 1,
    },
});
