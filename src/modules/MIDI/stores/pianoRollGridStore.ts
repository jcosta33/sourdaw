import { createStore } from '#/infra/store/createStore';

export type PianoRollGridState = {
    gridSnap: number; // piano roll Snap in beats, e.g. 0.25 for 1/16
};

export const defaultPianoRollGridState: PianoRollGridState = {
    gridSnap: 0.25,
};

export const pianoRollGridStore = createStore<PianoRollGridState>({
    initialData: defaultPianoRollGridState,
});
