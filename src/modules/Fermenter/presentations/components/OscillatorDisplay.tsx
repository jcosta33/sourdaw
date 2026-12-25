/**
 * The Oscillator tab's picture of the sound: its lines, the layer and voices they belong to, and the wave
 * shape keys.
 */
import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { oscillatorEngine } from '../../models/FermenterEngineSelector';
import { getEditedLayerIndex } from '../../models/FermenterLayerCount';
import { playsRealOutput } from '../../models/FermenterOscillatorShape';
import { ENGINE_NAMES, type FermenterPatch } from '../../models/FermenterPatch';
import { effectiveUnisonVoices } from '../../models/FermenterUnisonVoices';
import { waveLinesPatch } from '../../models/FermenterWaveLines';
import { useElementVisible } from '../hooks/useElementVisible';
import { useFermenterActiveVoiceCount } from '../hooks/useFermenterTelemetry';
import { useOscillatorPicture } from '../hooks/useOscillatorPicture';

import { engineHasOwnControls } from './engineHasOwnControls';
import { formatCents } from './knobValueText';
import { oscillatorPictureName } from './oscillatorPictureName';
import { WaveKeys } from './WaveKeys';

type OscillatorDisplayProps = {
    deviceId: string;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

/** How many unison voices play and how far apart, or nothing where a note has one. */
function voicesText(patch: FermenterPatch): string | null {
    if (engineHasOwnControls(patch.oscEngine)) {
        return null;
    }
    const voices = effectiveUnisonVoices(patch.unisonVoices);
    // "1 voice" would read as the number of notes sounding, which the tab row counts.
    return voices === 1 ? null : `${voices} voices, ${formatCents(patch.unisonDetune)}`;
}

export const OscillatorDisplay = ({ deviceId, patch, onParam }: OscillatorDisplayProps): ReactElement => {
    const wellRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const visible = useElementVisible(wellRef);
    // The same test as the tab row's voice count: no count means nothing has come from the instrument.
    const hasTelemetry = useFermenterActiveVoiceCount(deviceId) !== undefined;
    const showsOutput = playsRealOutput(patch.oscEngine);
    const available = !showsOutput || hasTelemetry;

    useOscillatorPicture({
        canvasRef,
        deviceId,
        engine: patch.oscEngine,
        patch: showsOutput ? null : waveLinesPatch(patch),
        visible,
        available,
    });

    const voices = voicesText(patch);

    return (
        <div
            ref={wellRef}
            data-oscillator-display
            className={cn(
                'daw-screen relative flex-1 shrink-0 overflow-clip rounded-[3px]',
                // FM's operators take a row of their own, so its picture gives up height for them.
                patch.oscEngine === 2 ? 'min-h-[120px]' : 'min-h-[150px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            {available ? (
                <canvas
                    ref={canvasRef}
                    role="img"
                    aria-label={oscillatorPictureName(patch)}
                    className="absolute inset-0 size-full [clip-path:inset(1px)]"
                />
            ) : (
                <p className="absolute inset-0 flex items-center justify-center text-[11px] leading-[14px] text-screen-label">
                    Output picture unavailable
                </p>
            )}
            {/* The lines start below these at the lowest height the picture takes. */}
            <div className="pointer-events-none absolute inset-x-3 top-[9px] flex justify-between gap-3 text-[11px] leading-[14px] whitespace-nowrap">
                <div className="flex min-w-0 gap-2">
                    <span className="text-device-fermenter">Layer {getEditedLayerIndex(patch.activeLayer) + 1}</span>
                    <span className="truncate text-screen-label">
                        {ENGINE_NAMES[oscillatorEngine(patch.oscEngine)]}
                    </span>
                </div>
                {voices === null ? null : <span className="text-screen-label">{voices}</span>}
            </div>
            <div className="absolute right-2.5 bottom-2.5">
                <WaveKeys
                    engine={patch.oscEngine}
                    waveform={patch.oscWaveform}
                    onChoose={(value) => onParam('oscWaveform', value)}
                />
            </div>
        </div>
    );
};
