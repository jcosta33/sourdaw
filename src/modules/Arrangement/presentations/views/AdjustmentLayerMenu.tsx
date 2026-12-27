import { type ReactElement, type RefObject } from 'react';

import { Pencil, Plus, Power, Settings2, Trash2 } from 'lucide-react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Slider } from '#/components/ui/slider';
import { captureGestureBeat } from '#/modules/Transport/stores';

import type { AdjustmentLayer, AdjustmentRegion } from '../../stores/adjustmentLayer';

/** Where the layer menu adds a region: under the pointer that opened it, or at the playhead. */
export type AddRegionTarget = { at: 'pointer'; beat: number } | { at: 'playhead' };

type OpenedMenu = {
    x: number;
    y: number;
    layer: AdjustmentLayer;
    /** What a key opened the menu on; null for one the pointer opened. */
    opener: HTMLElement | null;
};

export type OpenLayerMenu = OpenedMenu &
    ({ kind: 'layer'; addRegion: AddRegionTarget } | { kind: 'region'; region: AdjustmentRegion });

export type LayerMenuActions = {
    toggleLayer: (layerId: string) => void;
    editParameters: (layerId: string, byKey: boolean) => void;
    openAffectedTracks: (layerId: string, byKey: boolean) => void;
    addRegionAtBeat: (layerId: string, beat: number) => void;
    setLayerMix: (layerId: string, mix: number) => void;
    removeLayer: (layerId: string, byKey: boolean) => void;
    removeRegion: (layerId: string, regionId: string, byKey: boolean) => void;
};

type LayerItemProps = {
    layer: AdjustmentLayer;
    actions: LayerMenuActions;
    onClose: () => void;
};

const ToggleLayerItem = ({ layer, actions, onClose }: LayerItemProps): ReactElement => (
    <DawMenuButton
        leadingContent={<Power className="size-2.5" />}
        onClick={() => {
            actions.toggleLayer(layer.id);
            onClose();
        }}
    >
        {layer.enabled ? 'Disable Layer' : 'Enable Layer'}
    </DawMenuButton>
);

const AffectedTracksItem = ({ layer, actions, onClose }: LayerItemProps): ReactElement => (
    <DawMenuButton
        leadingContent={<Settings2 className="size-2.5" />}
        // A key press reaches the item as a click that counts no presses.
        onClick={(event) => {
            actions.openAffectedTracks(layer.id, event.detail === 0);
            onClose();
        }}
    >
        Affected Tracks…
    </DawMenuButton>
);

const RemoveLayerItem = ({ layer, actions, onClose }: LayerItemProps): ReactElement => (
    <DawMenuButton
        tone="danger"
        leadingContent={<Trash2 className="size-2.5" />}
        onClick={(event) => {
            actions.removeLayer(layer.id, event.detail === 0);
            onClose();
        }}
    >
        Remove Layer
    </DawMenuButton>
);

type LayerItemsProps = LayerItemProps & { addRegion: AddRegionTarget };

const LayerItems = ({ layer, actions, onClose, addRegion }: LayerItemsProps): ReactElement => {
    const shared = { layer, actions, onClose };
    return (
        <>
            <DawMenuMutedRow className="px-2">{layer.name}</DawMenuMutedRow>
            <ToggleLayerItem {...shared} />
            <DawMenuButton
                leadingContent={<Pencil className="size-2.5" />}
                onClick={(event) => {
                    actions.editParameters(layer.id, event.detail === 0);
                    onClose();
                }}
            >
                Edit Parameters…
            </DawMenuButton>
            <AffectedTracksItem {...shared} />
            <DawMenuButton
                leadingContent={<Plus className="size-2.5" />}
                onClick={() => {
                    // At the playhead the choice is the gesture, as Enter is on the row.
                    const beat = addRegion.at === 'pointer' ? addRegion.beat : captureGestureBeat();
                    actions.addRegionAtBeat(layer.id, beat);
                    onClose();
                }}
            >
                {addRegion.at === 'pointer' ? 'Add Region Here' : 'Add Region at Playhead'}
            </DawMenuButton>
            <DawMenuSeparator />
            <DawMenuMutedRow className="px-2">Mix</DawMenuMutedRow>
            <div className="px-2 pb-1.5">
                <Slider
                    min={0}
                    max={1}
                    step={0.01}
                    value={[layer.mix]}
                    onValueChange={(values: number[]) => actions.setLayerMix(layer.id, values[0] ?? layer.mix)}
                />
            </div>
            <DawMenuSeparator />
            <RemoveLayerItem {...shared} />
        </>
    );
};

type RegionItemsProps = LayerItemProps & { region: AdjustmentRegion };

/** A region's items, then the layer's, so that a row filled by regions loses none of them. */
const RegionItems = ({ layer, region, actions, onClose }: RegionItemsProps): ReactElement => {
    const shared = { layer, actions, onClose };
    return (
        <>
            <DawMenuMutedRow className="px-2">
                Region: {region.startBeat.toFixed(1)}–{region.endBeat.toFixed(1)}
            </DawMenuMutedRow>
            <DawMenuButton
                leadingContent={<Pencil className="size-2.5" />}
                onClick={(event) => {
                    actions.editParameters(layer.id, event.detail === 0);
                    onClose();
                }}
            >
                Edit Layer Parameters…
            </DawMenuButton>
            <DawMenuSeparator />
            <DawMenuButton
                tone="danger"
                leadingContent={<Trash2 className="size-2.5" />}
                onClick={(event) => {
                    actions.removeRegion(layer.id, region.id, event.detail === 0);
                    onClose();
                }}
            >
                Remove Region
            </DawMenuButton>
            <DawMenuSeparator />
            <ToggleLayerItem {...shared} />
            <AffectedTracksItem {...shared} />
            <RemoveLayerItem {...shared} />
        </>
    );
};

type AdjustmentLayerMenuProps = {
    menu: OpenLayerMenu;
    menuRef: RefObject<HTMLDivElement | null>;
    actions: LayerMenuActions;
    onClose: () => void;
};

export const AdjustmentLayerMenu = ({ menu, menuRef, actions, onClose }: AdjustmentLayerMenuProps): ReactElement => (
    <DawContextMenuSurface
        ref={menuRef}
        x={menu.x}
        y={menu.y}
        onClose={onClose}
        data-testid="adjustment-layer-context-menu"
        className="min-w-[180px] p-1"
        role="menu"
    >
        {menu.kind === 'layer' ? (
            <LayerItems layer={menu.layer} addRegion={menu.addRegion} actions={actions} onClose={onClose} />
        ) : (
            <RegionItems layer={menu.layer} region={menu.region} actions={actions} onClose={onClose} />
        )}
    </DawContextMenuSurface>
);
