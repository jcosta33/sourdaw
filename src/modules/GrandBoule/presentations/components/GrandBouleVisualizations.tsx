import { type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { Row, Stack } from '#/components/layout';

import { PianoModel3D } from './PianoModel3D';
import { SpectralWaterfall } from './SpectralWaterfall';
import { StringVibrationView } from './StringVibrationView';

const VISUALIZATIONS = [
    { id: 'piano', label: 'Piano keyboard' },
    { id: 'strings', label: 'String activity' },
    { id: 'spectrum', label: 'Spectrum history' },
] as const;

export type GrandBouleVisualization = (typeof VISUALIZATIONS)[number]['id'];

type GrandBouleVisualizationControlsProps = {
    visualizationId: string;
    engineReady: boolean;
    openVisualizations: readonly GrandBouleVisualization[];
    pianoPreviewHeld: boolean;
    onToggleVisualization: (visualization: GrandBouleVisualization) => void;
};

type GrandBouleVisualizationsProps = {
    visualizationId: string;
    deviceId: string;
    activeNotes: ReadonlyMap<number, number>;
    sustainPedal: number;
    lidPosition: number;
    analyser: AnalyserNode | null;
    sampleRate: number | undefined;
    openVisualizations: readonly GrandBouleVisualization[];
    onPreviewHoldChange: (held: boolean) => void;
    onPreviewNote: (midiNote: number, velocity: number) => (() => void) | undefined;
};

type Visualization = {
    id: GrandBouleVisualization;
    content: ReactElement;
};

function createVisualizations({
    deviceId,
    activeNotes,
    sustainPedal,
    lidPosition,
    analyser,
    sampleRate,
    openVisualizations,
    onPreviewHoldChange,
    onPreviewNote,
}: GrandBouleVisualizationsProps): readonly Visualization[] {
    const pianoVisible = openVisualizations.includes('piano');
    return [
        {
            id: 'piano',
            content: (
                <>
                    {pianoVisible ? (
                        <p className="text-caption text-muted-foreground">Click the piano keys to audition notes.</p>
                    ) : null}
                    <PianoModel3D
                        key={deviceId}
                        activeNotes={activeNotes}
                        sustainPedal={sustainPedal}
                        lidPosition={lidPosition}
                        visible={pianoVisible}
                        onPreviewNote={onPreviewNote}
                        onPreviewHoldChange={onPreviewHoldChange}
                        className="h-28 w-full @[26rem]:h-36"
                    />
                </>
            ),
        },
        {
            id: 'strings',
            content: (
                <>
                    <p className="text-caption text-muted-foreground">
                        Estimated string motion from note activity.
                        {activeNotes.size === 0 ? ' No notes are sounding.' : ''}
                    </p>
                    <StringVibrationView activeNotes={activeNotes} className="mt-auto h-20 w-full" />
                </>
            ),
        },
        {
            id: 'spectrum',
            content: (
                <>
                    <p className="text-caption text-muted-foreground">
                        {analyser
                            ? 'Recent frequency activity at the track output. The display stays dark during silence.'
                            : 'No track analyser is available.'}
                    </p>
                    {analyser ? (
                        <SpectralWaterfall
                            analyser={analyser}
                            sampleRate={sampleRate}
                            className="mt-auto h-20 w-full"
                        />
                    ) : null}
                </>
            ),
        },
    ];
}

export const GrandBouleVisualizationControls = ({
    visualizationId,
    engineReady,
    openVisualizations,
    pianoPreviewHeld,
    onToggleVisualization,
}: GrandBouleVisualizationControlsProps): ReactElement => (
    <Row justify="between" wrap gap={1.5}>
        <Row wrap gap={2} role="group" aria-label="Grand Boule visualizations">
            <span className="text-caption font-semibold text-foreground">Visualizations</span>
            {VISUALIZATIONS.map(({ id, label }) => {
                const expanded = openVisualizations.includes(id);
                const collapseDisabled = id === 'piano' && pianoPreviewHeld;
                return (
                    <DawPluginChip
                        key={id}
                        caps={false}
                        size="sm"
                        className="gap-1"
                        aria-disabled={collapseDisabled || undefined}
                        aria-expanded={expanded}
                        aria-controls={`${visualizationId}-${id}`}
                        onClick={() => {
                            if (collapseDisabled) {
                                return;
                            }
                            onToggleVisualization(id);
                        }}
                    >
                        {label}
                        <ChevronDown aria-hidden="true" className={expanded ? 'size-3 rotate-180' : 'size-3'} />
                    </DawPluginChip>
                );
            })}
        </Row>
        <DawPluginMetricTile
            compact
            className="grand-boule-window"
            label="WASM engine"
            value={engineReady ? 'ready' : 'idle'}
        />
    </Row>
);

export const GrandBouleVisualizations = (props: GrandBouleVisualizationsProps): ReactElement => {
    const { visualizationId, openVisualizations } = props;

    return (
        <div className="@container min-w-0" hidden={openVisualizations.length === 0}>
            <div className="grid gap-2 @[26rem]:grid-cols-2">
                {createVisualizations(props).map(({ id, content }) => {
                    const expanded = openVisualizations.includes(id);
                    return (
                        <div
                            id={`${visualizationId}-${id}`}
                            key={id}
                            hidden={!expanded}
                            className={id === 'piano' ? '@[26rem]:col-span-2' : undefined}
                        >
                            {expanded || id === 'piano' ? (
                                <Stack gap={2} className="grand-boule-window h-full min-w-0 p-2">
                                    {content}
                                </Stack>
                            ) : null}
                        </div>
                    );
                })}
            </div>
        </div>
    );
};
