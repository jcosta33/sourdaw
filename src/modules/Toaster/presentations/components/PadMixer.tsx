/**
 * Pad Mixer — a channel strip for every pad: volume fader, pan readout, mute, solo and name.
 */
import { type ReactElement } from 'react';

import { TOASTER_PAD_COUNT, type PadState } from '../../models/ToasterKit';

import { PadMixerStrip } from './PadMixerStrip';
import { useFaderDrag } from './useFaderDrag';

type PadMixerProps = {
    pads: PadState[];
    /** The strip whose name is marked, as the pad being edited. */
    selectedIndex?: number;
    /** With it, a strip's name is a button that chooses that pad. */
    onSelectPad?: (padIndex: number) => void;
    onPadParam: (padIndex: number, key: string, value: number) => void;
};

export const PadMixer = ({ pads, selectedIndex, onSelectPad, onPadParam }: PadMixerProps): ReactElement => {
    const startDrag = useFaderDrag();

    return (
        <div className="toaster-mixer grid h-full grid-cols-[repeat(16,minmax(48px,1fr))] grid-rows-[100%] scroll-px-1 overflow-x-auto focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid">
            {pads.slice(0, TOASTER_PAD_COUNT).map((pad, index) => (
                <PadMixerStrip
                    key={pad.id}
                    pad={pad}
                    selected={index === selectedIndex}
                    onSelect={onSelectPad ? () => onSelectPad(index) : undefined}
                    onParam={(key, value) => onPadParam(index, key, value)}
                    startDrag={startDrag}
                />
            ))}
        </div>
    );
};
