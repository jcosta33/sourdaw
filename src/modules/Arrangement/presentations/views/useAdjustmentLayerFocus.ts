import { type FocusEvent, type RefObject, useRef, useState } from 'react';

import { useAnnouncement } from '#/components/daw/useAnnouncement';
import { useItemFocusRecovery } from '#/components/useItemFocusRecovery';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { adjustmentLayerStore, type AdjustmentLayer } from '../../stores/adjustmentLayer';

import { useItemFocus } from './useItemFocus';

type AdjustmentLayerFocusInput = {
    layers: readonly AdjustmentLayer[];
    menuRef: RefObject<HTMLDivElement | null>;
    /** Where focus goes when the last layer, which held it, takes the strip with it. */
    focusAfterCollapse: (() => void) | undefined;
};

/** Runs a removal that a key asked for, or one by pointer, which moves focus to no neighbour. */
const removeHeld = async (
    setUnrecovered: (itemId: string | null) => void,
    itemId: string,
    byKey: boolean,
    remove: () => Promise<unknown>
): Promise<void> => {
    setUnrecovered(byKey ? null : itemId);
    try {
        await remove();
    } finally {
        setUnrecovered(null);
    }
};

const removeHeldLayer = async ({
    layers,
    layerId,
    byKey,
    setUnrecovered,
    announce,
}: {
    layers: readonly AdjustmentLayer[];
    layerId: string;
    byKey: boolean;
    setUnrecovered: (itemId: string | null) => void;
    announce: (text: string) => void;
}): Promise<void> => {
    const layer = layers.find((candidate) => candidate.id === layerId);
    await removeHeld(setUnrecovered, layerId, byKey, () =>
        executeUserAppAction({ type: 'removeAdjustmentLayer', payload: { layerId } })
    );
    const currentLayers = adjustmentLayerStore.value?.layers;
    if (layer && currentLayers && !currentLayers.some((candidate) => candidate.id === layerId)) {
        announce(`${layer.name} adjustment layer removed`);
    }
};

const removeHeldRegion = async ({
    layers,
    layerId,
    regionId,
    byKey,
    setUnrecovered,
    announce,
    onPointerRemoved,
}: {
    layers: readonly AdjustmentLayer[];
    layerId: string;
    regionId: string;
    byKey: boolean;
    setUnrecovered: (itemId: string | null) => void;
    announce: (text: string) => void;
    onPointerRemoved: () => void;
}): Promise<void> => {
    const region = layers
        .find((candidate) => candidate.id === layerId)
        ?.regions.find((candidate) => candidate.id === regionId);
    await removeHeld(setUnrecovered, regionId, byKey, () =>
        executeUserAppAction({ type: 'removeAdjustmentRegion', payload: { layerId, regionId } })
    );
    const currentLayer = adjustmentLayerStore.value?.layers.find((candidate) => candidate.id === layerId);
    if (region && currentLayer && !currentLayer.regions.some((candidate) => candidate.id === regionId)) {
        announce(`Adjustment region, beats ${region.startBeat.toFixed(2)} to ${region.endBeat.toFixed(2)} removed`);
    }
    if (!byKey) {
        onPointerRemoved();
    }
};

/** Which layer row and region hold the strip's focus, and where it goes when either goes. */
export const useAdjustmentLayerFocus = ({ layers, menuRef, focusAfterCollapse }: AdjustmentLayerFocusInput) => {
    const [heldLayerId, setHeldLayerId] = useState<string | null>(null);
    /** A region asked to take the focus, which its row mounts even out of view. */
    const [requestedRegionId, setRequestedRegionId] = useState<string | null>(null);
    const rowsRef = useRef(new Map<string, HTMLElement>());
    const { registerButton, requestFocus } = useItemFocus();
    const { announcement, announce } = useAnnouncement();

    const focusRow = (layerId: string): void => {
        rowsRef.current.get(layerId)?.focus({ preventScroll: true });
    };
    const heldLayer = layers.find((layer) => layer.id === heldLayerId);
    const heldRegions = (heldLayer?.regions ?? []).toSorted((first, second) => first.startBeat - second.startBeat);

    // After useItemFocus, so that a requested focus lands before a lost one is looked for; and the
    // regions before the layers, whose rows take what no region can.
    const regionFocus = useItemFocusRecovery({
        orderedIds: heldRegions.map((region) => region.id),
        focusItem: (regionId) => {
            setRequestedRegionId(regionId);
            requestFocus(regionId);
        },
        focusAfterLast: () => {
            if (heldLayer) {
                focusRow(heldLayer.id);
            }
        },
    });
    const layerFocus = useItemFocusRecovery({
        orderedIds: layers.map((layer) => layer.id),
        focusItem: focusRow,
        focusAfterLast: () => focusAfterCollapse?.(),
    });

    return {
        announcement,
        requestedRegionId,
        registerRegion: registerButton,
        registerRow:
            (layerId: string) =>
            (row: HTMLElement | null): (() => void) | undefined => {
                if (!row) {
                    return undefined;
                }
                rowsRef.current.set(layerId, row);
                return () => {
                    rowsRef.current.delete(layerId);
                };
            },
        /** Something in a layer's row took the focus: the row, a key, a region or an edge. */
        holdFocus: (layerId: string, regionId: string | null): void => {
            setHeldLayerId(layerId);
            layerFocus.ownFocus(layerId);
            if (regionId === null) {
                regionFocus.releaseFocus();
                return;
            }
            regionFocus.ownFocus(regionId);
            setRequestedRegionId(null);
        },
        releaseFocusOnBlur: (event: FocusEvent<HTMLElement>): void => {
            // A menu opened from the row or a region keeps it as the owner.
            if (menuRef.current?.contains(event.relatedTarget)) {
                return;
            }
            regionFocus.releaseFocusOnBlur(event);
            layerFocus.releaseFocusOnBlur(event);
        },
        removeLayer: (layerId: string, byKey: boolean): void => {
            void removeHeldLayer({ layers, layerId, byKey, setUnrecovered: layerFocus.setUnrecovered, announce });
        },
        removeRegion: (layerId: string, regionId: string, byKey: boolean): void => {
            void removeHeldRegion({
                layers,
                layerId,
                regionId,
                byKey,
                setUnrecovered: regionFocus.setUnrecovered,
                announce,
                onPointerRemoved: () => {
                    // A menu a key opened hands the focus back to the region, and the layer with it.
                    if (!rowsRef.current.get(layerId)?.contains(document.activeElement)) {
                        layerFocus.releaseFocusOf(layerId);
                    }
                },
            });
        },
    };
};

export type AdjustmentLayerFocus = ReturnType<typeof useAdjustmentLayerFocus>;
