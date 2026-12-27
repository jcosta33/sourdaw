import { type RefObject, useEffect, useState } from 'react';

import type { AdjustmentLayer } from '../../stores/adjustmentLayer';
import type { AddRegionTarget, OpenLayerMenu } from './AdjustmentLayerMenu';

type LayerMenuTarget = {
    x: number;
    y: number;
    layerId: string;
    opener: HTMLElement | null;
    addRegion: AddRegionTarget;
};

type RegionMenuTarget = {
    x: number;
    y: number;
    layerId: string;
    regionId: string;
    opener: HTMLElement | null;
};

type LayerContextMenu =
    { kind: 'none' } | ({ kind: 'layer' } & LayerMenuTarget) | ({ kind: 'region' } & RegionMenuTarget);

type UseLayerContextMenuOptions = {
    layers: readonly AdjustmentLayer[];
    menuRef: RefObject<HTMLDivElement | null>;
};

export type UseLayerContextMenuResult = {
    openMenu: OpenLayerMenu | null;
    opener: HTMLElement | null;
    openLayerMenu: (target: LayerMenuTarget) => void;
    openRegionMenu: (target: RegionMenuTarget) => void;
    closeMenu: () => void;
};

const CLOSED_MENU: LayerContextMenu = { kind: 'none' };

export const resolveOpenLayerMenu = (
    contextMenu: LayerContextMenu,
    layers: readonly AdjustmentLayer[]
): OpenLayerMenu | null => {
    if (contextMenu.kind === 'none') {
        return null;
    }

    const layer = layers.find((candidate) => candidate.id === contextMenu.layerId);
    if (!layer) {
        return null;
    }

    if (contextMenu.kind === 'layer') {
        return {
            kind: 'layer',
            x: contextMenu.x,
            y: contextMenu.y,
            layer,
            addRegion: contextMenu.addRegion,
            opener: contextMenu.opener,
        };
    }

    const region = layer.regions.find((candidate) => candidate.id === contextMenu.regionId);
    if (!region) {
        return null;
    }

    return {
        kind: 'region',
        x: contextMenu.x,
        y: contextMenu.y,
        layer,
        region,
        opener: contextMenu.opener,
    };
};

export const useLayerContextMenu = ({ layers, menuRef }: UseLayerContextMenuOptions): UseLayerContextMenuResult => {
    const [contextMenu, setContextMenu] = useState<LayerContextMenu>(CLOSED_MENU);
    const openMenu = resolveOpenLayerMenu(contextMenu, layers);

    if (contextMenu.kind !== 'none' && openMenu === null) {
        setContextMenu(CLOSED_MENU);
    }

    const isOpen = openMenu !== null;

    useEffect(() => {
        if (!isOpen) {
            return undefined;
        }

        const handleOutsideMouseDown = (event: globalThis.MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                setContextMenu(CLOSED_MENU);
            }
        };

        const handleEscapeKeyDown = (event: globalThis.KeyboardEvent) => {
            if (event.key === 'Escape') {
                setContextMenu(CLOSED_MENU);
            }
        };

        window.addEventListener('mousedown', handleOutsideMouseDown);
        window.addEventListener('keydown', handleEscapeKeyDown);
        return () => {
            window.removeEventListener('mousedown', handleOutsideMouseDown);
            window.removeEventListener('keydown', handleEscapeKeyDown);
        };
    }, [isOpen, menuRef]);

    const openLayerMenu = (target: LayerMenuTarget) => {
        setContextMenu({ kind: 'layer', ...target });
    };

    const openRegionMenu = (target: RegionMenuTarget) => {
        setContextMenu({ kind: 'region', ...target });
    };

    const closeMenu = () => {
        setContextMenu(CLOSED_MENU);
    };

    return {
        openMenu,
        opener: openMenu?.opener ?? null,
        openLayerMenu,
        openRegionMenu,
        closeMenu,
    };
};
