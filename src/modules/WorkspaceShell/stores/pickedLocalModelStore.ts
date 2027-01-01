import { createStore } from '#/infra/store/createStore';

type PickedLocalModelState = {
    /** The local model the user picked for the next load. It outlives a badge and lasts for the session only. */
    modelId: string | null;
};

export const pickedLocalModelStore = createStore<PickedLocalModelState>({
    initialData: { modelId: null },
});
