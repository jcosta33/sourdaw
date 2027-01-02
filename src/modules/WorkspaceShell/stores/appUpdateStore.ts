import { createStore } from '#/infra/store/createStore';

export type AppUpdateState = {
    readonly checking: boolean;
    readonly update: SourdawAppUpdateNotice | null;
    readonly dismissedVersion: string | null;
};

export const defaultAppUpdateState: AppUpdateState = {
    checking: false,
    update: null,
    dismissedVersion: null,
};

export const appUpdateStore = createStore<AppUpdateState>({
    initialData: defaultAppUpdateState,
});
