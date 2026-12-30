import { render, screen } from '@testing-library/react';
import { createRef, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { type DrivenValueHandle } from '#/components/daw/drivenValueHandle';

import { AutomatedStripValue } from '../expandedChannelStrip/AutomatedStripValue';

type PlayingReadingStub = { text: string; value: number };

vi.mock('#/modules/Transport/presentations/views', () => ({
    PlayingMixerReading: ({ children }: { children: (reading: PlayingReadingStub) => ReactNode }) =>
        children({ text: '-3.0', value: 0.7 }),
}));

const DESCRIPTION_ID = 'automated-strip-value-description';

describe('AutomatedStripValue', () => {
    it('says the automated line is drawn on the fader for gain', () => {
        render(
            <AutomatedStripValue
                trackId="track-1"
                automationMode="read"
                parameter="gain"
                value="-6.0"
                baseValue="-6.0 dB"
                followsPlaying={false}
                descriptionId={DESCRIPTION_ID}
                drivenValueRef={createRef<DrivenValueHandle>()}
                signPlace="open"
            />
        );

        expect(
            screen.getByTitle('Base gain -6.0 dB. The line on the fader shows the automated level.')
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                'Automation drives this gain. Base gain -6.0 dB. The line on the fader shows the automated level.'
            )
        ).toHaveAttribute('id', DESCRIPTION_ID);
    });

    it('says the automated ring is drawn on the knob for pan', () => {
        render(
            <AutomatedStripValue
                trackId="track-1"
                automationMode="read"
                parameter="pan"
                value="L20"
                baseValue="L20"
                followsPlaying={false}
                descriptionId={DESCRIPTION_ID}
                drivenValueRef={createRef<DrivenValueHandle>()}
                signPlace="open"
            />
        );

        expect(screen.getByTitle('Base pan L20. The ring on the knob shows the automated pan.')).toBeInTheDocument();
        expect(
            screen.getByText(
                'Automation drives this pan. Base pan L20. The ring on the knob shows the automated pan.'
            )
        ).toHaveAttribute('id', DESCRIPTION_ID);
    });
});
