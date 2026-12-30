import { createStore } from '#/infra/store/createStore';

export const loopStationProjectRevisionStore = createStore<number>({ initialData: 0 });
