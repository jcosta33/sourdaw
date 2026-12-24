import { type ReactElement } from 'react';

import { FADER_CAP_HEIGHT } from './faderTravel';
import { type StartFaderDrag } from './useFaderDrag';

type PadMixerFaderProps = {
    padName: string;
    volume: number;
    muted: boolean;
    onVolume: (volume: number) => void;
    startDrag: StartFaderDrag;
};

function volumeForKey(key: string, shiftKey: boolean, volume: number): number | null {
    const step = shiftKey ? 0.1 : 0.05;
    if (key === 'ArrowUp' || key === 'ArrowRight') {
        return Math.min(1, volume + step);
    }
    if (key === 'ArrowDown' || key === 'ArrowLeft') {
        return Math.max(0, volume - step);
    }
    if (key === 'Home') {
        return 0;
    }
    return key === 'End' ? 1 : null;
}

export const PadMixerFader = ({ padName, volume, muted, onVolume, startDrag }: PadMixerFaderProps): ReactElement => {
    const percent = Math.round(volume * 100);

    return (
        <div
            className="toaster-fader relative min-h-[50px] w-[30px] flex-1 cursor-grab touch-none select-none active:cursor-grabbing focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid"
            role="slider"
            tabIndex={0}
            aria-label={`${padName} volume`}
            aria-orientation="vertical"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent}%`}
            onKeyDown={(event) => {
                // With Cmd, Ctrl or Alt held the key is the app's shortcut.
                if (event.metaKey || event.ctrlKey || event.altKey) {
                    return;
                }
                const next = volumeForKey(event.key, event.shiftKey, volume);
                if (next !== null) {
                    event.preventDefault();
                    onVolume(next);
                }
            }}
            onPointerDown={(event) => startDrag(event, { volume, onVolume })}
        >
            <span
                aria-hidden="true"
                data-fader-cap=""
                data-muted={muted ? '' : undefined}
                className="toaster-fader-cap absolute left-1 w-[22px] rounded-micro"
                style={{ height: FADER_CAP_HEIGHT, top: `calc((100% - ${FADER_CAP_HEIGHT}px) * ${1 - volume})` }}
            />
        </div>
    );
};
