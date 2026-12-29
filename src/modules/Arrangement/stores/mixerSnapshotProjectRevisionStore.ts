import { createStore } from '#/infra/store/createStore';

export const mixerSnapshotProjectRevisionStore = createStore<number>({ initialData: 0 });
