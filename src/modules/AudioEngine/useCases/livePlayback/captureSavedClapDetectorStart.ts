import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { valuesEqual } from '#/utils/structuralEquality';

import { nativeClapDetectorStatusStore } from '../../stores/nativeClapDetectorStatusStore';

let startRequest = 0;

export function invalidateSavedClapDetectorStart(): void {
    startRequest += 1;
    nativeClapDetectorStatusStore.set(null);
}

export function captureSavedClapDetectorStart() {
    invalidateSavedClapDetectorStart();
    const saved = sidechainStore.value?.clapDetectorRoute;
    if (!saved) {
        return null;
    }
    const route = { ...saved, clapDetector: { ...saved.clapDetector } };
    const root = captureProjectRootIdentity();
    const request = startRequest;
    let changed = false;
    const release = sidechainStore.subscribe((value) => {
        if (!valuesEqual(route, value?.clapDetectorRoute)) {
            changed = true;
            if (ownsStart()) {
                nativeClapDetectorStatusStore.set(null);
            }
        }
    });

    function ownsStart(): boolean {
        return startRequest === request && captureProjectRootIdentity() === root;
    }
    return {
        route,
        ownsStart,
        ownsRoute: () => ownsStart() && !changed && valuesEqual(route, sidechainStore.value?.clapDetectorRoute),
        release,
    };
}
