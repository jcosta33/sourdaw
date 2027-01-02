import { createStore } from '#/infra/store/createStore';

export const bootShiftStore = createStore<boolean>({
    initialData: false,
});
