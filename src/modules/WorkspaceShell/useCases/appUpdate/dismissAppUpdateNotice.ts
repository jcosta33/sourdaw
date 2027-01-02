import { appUpdateStore, defaultAppUpdateState } from '../../stores/appUpdateStore';

export function dismissAppUpdateNotice(): void {
    const state = appUpdateStore.value ?? defaultAppUpdateState;
    if (state.update === null) {
        return;
    }
    appUpdateStore.set({
        ...state,
        dismissedVersion: state.update.latestVersion,
    });
}
