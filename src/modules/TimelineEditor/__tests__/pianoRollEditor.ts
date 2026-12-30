import { type PianoRollProps } from '../presentations/views/ClipView/pianoRoll/usePianoRollViewSurface';

/** The clip editor around a roll that is rendered on its own: no slot, and the first lane shown. */
export const bareClipEditor: PianoRollProps['editor'] = {
    renderClipSlot: () => null,
    firstLane: { shown: true, name: 'Velocity', onToggle: () => {} },
};
