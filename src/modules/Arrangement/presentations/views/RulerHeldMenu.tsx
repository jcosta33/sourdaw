import { type ReactElement } from 'react';

import { addMarkerAt, setMarkerFlagColor } from './markerFlagActions';
import { RulerMarkerMenu } from './RulerMarkerMenu';
import { type useMarkerFlagKeyboard } from './useMarkerFlagKeyboard';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

type RulerHeldMenuProps = {
    menu: NonNullable<RulerMarkerFlagsModel['menu']>;
    model: RulerMarkerFlagsModel;
    keyboard: Pick<ReturnType<typeof useMarkerFlagKeyboard>, 'holdFocus' | 'releaseFocus' | 'deleteMarker'>;
};

/** The ruler's menu, which for a marker holds the focus on its flag's behalf. */
export const RulerHeldMenu = ({ menu, model, keyboard }: RulerHeldMenuProps): ReactElement => (
    // The menu is portalled out, but its focus still bubbles here.
    <div
        className="contents"
        onFocus={() => {
            if (menu.kind === 'marker') {
                keyboard.holdFocus(menu.markerId);
            }
        }}
    >
        <RulerMarkerMenu
            menu={menu}
            markerColor={
                menu.kind === 'marker' ? model.markers.find((marker) => marker.id === menu.markerId)?.color : undefined
            }
            onClose={() => {
                // A menu a key opened hands the focus back to its flag, which a window without the focus
                // tells of only once it has it again. So the flag stays the owner until its own blur.
                const handsFocusBack = menu.kind === 'marker' && menu.fromKeyboard;
                if (!handsFocusBack) {
                    keyboard.releaseFocus();
                }
                model.setMenu(null);
            }}
            onAdd={addMarkerAt}
            onRename={model.startRename}
            onColor={setMarkerFlagColor}
            onDelete={(markerId, fromKeyboard) => {
                void keyboard.deleteMarker(markerId, fromKeyboard);
            }}
        />
    </div>
);
