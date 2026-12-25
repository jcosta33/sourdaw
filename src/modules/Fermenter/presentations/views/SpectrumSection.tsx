/**
 * The Spectrum tab: the spectrum of the instrument's output, which takes the spare height, over its waveform.
 * A view, because the sample rate comes from the audio engine.
 */
import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';
import { getAudioSampleRate } from '#/modules/AudioEngine/useCases';

import { PartGroup } from '../components/PartGroup';
import { ResponsiveOutputTrace } from '../components/ResponsiveOutputTrace';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';

export const SpectrumSection = ({ deviceId }: { deviceId: string }): ReactElement => (
    <div className="flex min-w-0 flex-1 flex-col gap-3.5">
        <PartGroup name="Spectrum" className="flex-1">
            <SpectrumAnalyzer deviceId={deviceId} sampleRate={getAudioSampleRate()} />
        </PartGroup>
        <Stack gap={1} shrink={false} className="min-w-0">
            <h3 className="text-xs font-semibold text-foreground">Output waveform</h3>
            <ResponsiveOutputTrace deviceId={deviceId} />
        </Stack>
    </div>
);
