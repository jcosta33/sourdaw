import { createStore } from '#/infra/store/createStore';

export const setlistProjectRevisionStore = createStore<number>({ initialData: 0 });
