import { webMidiSubscriptionState } from './webMidiSubscriptionState';

export function disposeWebMidiSubscriptions(): void {
    const {
        disposeTrackStoreSubscription,
        disposeYeastNotesOffSubscription,
        disposeRecordedControllerTakeSubscription,
        disposeHostedSinkMoveSubscription,
        disposeInputResetListener,
    } = webMidiSubscriptionState;
    webMidiSubscriptionState.disposeTrackStoreSubscription = null;
    webMidiSubscriptionState.disposeYeastNotesOffSubscription = null;
    webMidiSubscriptionState.disposeRecordedControllerTakeSubscription = null;
    webMidiSubscriptionState.disposeHostedSinkMoveSubscription = null;
    webMidiSubscriptionState.disposeInputResetListener = null;

    try {
        disposeTrackStoreSubscription?.();
    } finally {
        try {
            disposeYeastNotesOffSubscription?.();
        } finally {
            try {
                disposeRecordedControllerTakeSubscription?.();
            } finally {
                try {
                    disposeHostedSinkMoveSubscription?.();
                } finally {
                    disposeInputResetListener?.();
                }
            }
        }
    }
}
