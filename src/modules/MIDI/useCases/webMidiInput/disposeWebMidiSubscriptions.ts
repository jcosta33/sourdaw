import { webMidiSubscriptionState } from './webMidiSubscriptionState';

/** Run every disposer, in order, even when an earlier one throws. */
function disposeInOrder(disposers: ReadonlyArray<(() => void) | null>): void {
    if (disposers.length === 0) {
        return;
    }
    const [first, ...rest] = disposers;
    try {
        first?.();
    } finally {
        disposeInOrder(rest);
    }
}

export function disposeWebMidiSubscriptions(): void {
    const {
        disposeTrackStoreSubscription,
        disposeYeastNotesOffSubscription,
        disposeRecordedControllerTakeSubscription,
        disposeLiveHoldReleaseListener,
        disposeHostedSinkSubscription,
    } = webMidiSubscriptionState;
    webMidiSubscriptionState.disposeTrackStoreSubscription = null;
    webMidiSubscriptionState.disposeYeastNotesOffSubscription = null;
    webMidiSubscriptionState.disposeRecordedControllerTakeSubscription = null;
    webMidiSubscriptionState.disposeLiveHoldReleaseListener = null;
    webMidiSubscriptionState.disposeHostedSinkSubscription = null;

    disposeInOrder([
        disposeTrackStoreSubscription,
        disposeYeastNotesOffSubscription,
        disposeRecordedControllerTakeSubscription,
        disposeLiveHoldReleaseListener,
        disposeHostedSinkSubscription,
    ]);
}
