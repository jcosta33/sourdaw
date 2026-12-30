import { type RefObject, useEffect } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { toasterStore } from '../../../stores/toasterStore';
import { getToasterStepLights } from '../../../useCases/getToasterStepLights';
import { findPadLight, lightPadElement } from '../../components/padLight';
import { useToasterPlayhead } from '../../hooks/useToasterPlayhead';

type PadPlayheadLightsProps = {
    deviceId: string;
    padsRef: RefObject<HTMLElement | null>;
};

/**
 * Lights the pads the playing pattern sounds. It alone redraws with the playhead and renders nothing, so no
 * pad renders per step. With reduced motion the pattern leaves the pads dark.
 */
export const PadPlayheadLights = ({ deviceId, padsRef }: PadPlayheadLightsProps): null => {
    const currentStep = useToasterPlayhead(deviceId);
    const isPlaying = useStoreSelector(toasterStore, (instances) => instances?.[deviceId]?.isPlaying === true);

    useEffect(() => {
        const state = toasterStore.value?.[deviceId];
        if (!isPlaying || !state || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return;
        }
        for (const { padIndex, strength } of getToasterStepLights({ deviceId, kit: state.kit, currentStep })) {
            lightPadElement(findPadLight(padsRef.current, padIndex), strength);
        }
    }, [deviceId, currentStep, isPlaying, padsRef]);

    return null;
};
