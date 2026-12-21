import { type ReactElement } from 'react';

import { DawControlStrip } from '#/components/daw/DawControlStrip';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { disableWarp, enableWarp, getStretchModeInfo, setStretchMode } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';

import { AVAILABLE_STRETCH_MODES, type WaveformWarpState } from './waveformModel';

type WaveformEditorToolbarProps = {
    clipId: string;
    zoom: number;
    onZoomChange: (zoom: number) => void;
    warpState: WaveformWarpState;
};

type WaveformWarpControlsProps = {
    clipId: string;
    warpState: WaveformWarpState;
};

const WaveformWarpControls = ({ clipId, warpState }: WaveformWarpControlsProps): ReactElement => {
    const handleToggleWarp = (): void => {
        if (warpState.enabled) {
            void disableWarp(clipId);
        } else {
            void enableWarp(clipId);
        }
    };
    const handleStretchMode = (mode: WaveformWarpState['stretchMode']): void => {
        void setStretchMode(clipId, mode);
    };
    return (
        <>
            <Button
                variant={warpState.enabled ? 'secondary' : 'ghost'}
                size="xs"
                onClick={handleToggleWarp}
                className={cn(
                    'text-[10px] px-2',
                    warpState.enabled && 'text-[var(--color-accent-peach)] border-[var(--color-accent-peach)]/30'
                )}
                aria-pressed={warpState.enabled}
                aria-label="Toggle warp mode"
            >
                Warp
            </Button>
            {warpState.enabled ? (
                <>
                    {AVAILABLE_STRETCH_MODES.length > 1 ? (
                        <Row gap={0.5} className="rounded-md border border-border/40 p-0.5">
                            {AVAILABLE_STRETCH_MODES.map((mode) => (
                                <Button
                                    key={mode}
                                    variant={warpState.stretchMode === mode ? 'secondary' : 'ghost'}
                                    size="icon-xs"
                                    onClick={() => handleStretchMode(mode)}
                                    className="text-[9px] w-auto px-1.5 h-5"
                                    aria-pressed={warpState.stretchMode === mode}
                                >
                                    {getStretchModeInfo(mode).name}
                                </Button>
                            ))}
                        </Row>
                    ) : null}
                    <span className="text-[10px] text-[var(--color-accent-peach)]/70">
                        {warpState.markers.length} marker{warpState.markers.length !== 1 ? 's' : ''}
                    </span>
                </>
            ) : null}
        </>
    );
};

export const WaveformEditorToolbar = ({
    clipId,
    zoom,
    onZoomChange,
    warpState,
}: WaveformEditorToolbarProps): ReactElement => (
    <DawControlStrip>
        <span className="text-[10px] text-muted-foreground">Zoom:</span>
        <Slider
            value={[zoom * 100]}
            onValueChange={([value]) => {
                if (value !== undefined) {
                    onZoomChange(value / 100);
                }
            }}
            min={25}
            max={400}
            step={25}
            className="w-20"
            aria-label="Waveform zoom"
        />
        <div
            className="w-px h-4 mx-1"
            style={{
                background:
                    'linear-gradient(180deg, rgba(255,255,255,0.06) 0%, rgba(255,255,255,0.02) 50%, rgba(0,0,0,0.2) 100%)',
            }}
        />
        <WaveformWarpControls clipId={clipId} warpState={warpState} />
    </DawControlStrip>
);
