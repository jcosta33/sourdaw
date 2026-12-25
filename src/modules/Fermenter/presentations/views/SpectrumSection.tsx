/**
 * The Spectrum tab: the spectrum of the instrument's own output over its waveform, sharing the spare height two
 * to one. A view, because the tap on the output and the sample rate come from the audio engine.
 */
import { type ReactElement, useRef } from 'react';

import { getAudioSampleRate } from '#/modules/AudioEngine/useCases';

import { OutputWaveform } from '../components/OutputWaveform';
import { PartGroup } from '../components/PartGroup';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';
import { useDeviceOutputTap } from '../hooks/useDeviceOutputTap';
import { useElementVisible } from '../hooks/useElementVisible';

export const SpectrumSection = ({ deviceId }: { deviceId: string }): ReactElement => {
    const sectionRef = useRef<HTMLDivElement>(null);
    const visible = useElementVisible(sectionRef);
    const { analyser, engineAvailable } = useDeviceOutputTap(deviceId, visible);

    return (
        <div ref={sectionRef} className="flex min-w-0 flex-1 flex-col gap-3.5">
            <PartGroup name="Spectrum" className="shrink-0 grow-2">
                <SpectrumAnalyzer
                    analyser={analyser}
                    engineAvailable={engineAvailable}
                    sampleRate={getAudioSampleRate()}
                />
            </PartGroup>
            <PartGroup name="Waveform" className="shrink-0 grow">
                <OutputWaveform analyser={analyser} engineAvailable={engineAvailable} />
            </PartGroup>
        </div>
    );
};
