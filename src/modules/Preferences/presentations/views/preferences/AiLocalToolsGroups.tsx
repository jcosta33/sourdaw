import { type ReactElement } from 'react';

import { Grid } from '#/components/layout';
import { Separator } from '#/components/ui/separator';
import { CapabilityReportPanel, ModelManagerPanel } from '#/modules/BrowserAi/presentations/views';

import { FieldGroup } from '../preferencesShared';

/** The AI page's groups for what runs in the browser. None of them depends on the hosted provider. */
export const AiLocalToolsGroups = (): ReactElement => (
    <>
        <FieldGroup label="Browser AI">
            <p className="text-caption text-text-tertiary leading-relaxed mb-2">
                Kokoro vocal previews run locally in the browser. No server required.
            </p>
            <div className="border border-border/30 rounded overflow-hidden">
                <CapabilityReportPanel />
            </div>
        </FieldGroup>
        <Separator />
        <FieldGroup label="AI Model Manager">
            <div className="border border-border/30 rounded overflow-hidden max-h-[400px] overflow-y-auto">
                <ModelManagerPanel />
            </div>
        </FieldGroup>
        <Separator />
        <FieldGroup label="Audio Analysis">
            <p className="text-caption text-text-tertiary leading-relaxed">
                Audio analysis features (pitch detection, spectral analysis, polyphonic audio-to-MIDI) run entirely in
                the browser. No API key required.
            </p>
            <Grid cols={2} gapX={4} gapY={0.5} className="mt-1.5 text-caption">
                <span className="text-muted-foreground">Polyphonic MIDI</span>
                <span className="text-right text-foreground">@spotify/basic-pitch</span>
                <span className="text-muted-foreground">Pitch Detection</span>
                <span className="text-right text-foreground">pitchy (McLeod)</span>
                <span className="text-muted-foreground">Feature Extraction</span>
                <span className="text-right text-foreground">meyda</span>
            </Grid>
        </FieldGroup>
    </>
);
