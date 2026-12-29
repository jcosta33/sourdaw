import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { valuesEqual } from '#/utils/structuralEquality';

import { nativeClapDetectorStatusStore } from '../../stores/nativeClapDetectorStatusStore';

import { invalidateSavedClapDetectorStart } from './invalidateSavedClapDetectorStart';

export function captureSavedClapDetectorStart() {
    const ownsRequest = invalidateSavedClapDetectorStart();
    const saved = sidechainStore.value?.clapDetectorRoute;
    if (!saved) {
        return null;
    }
    const { id, sourceTrackId, targetTrackId, targetDeviceId, clapDetector } = saved;
    const { pluginId, descriptorId, sourceChannel, portId } = clapDetector;
    const route = {
        id,
        sourceTrackId,
        targetTrackId,
        targetDeviceId,
        clapDetector: { pluginId, descriptorId, sourceChannel, portId },
    };
    const root = captureProjectRootIdentity();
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
        return ownsRequest() && captureProjectRootIdentity() === root;
    }
    return {
        route,
        ownsStart,
        ownsRoute: () => ownsStart() && !changed && valuesEqual(route, sidechainStore.value?.clapDetectorRoute),
        release,
    };
}
