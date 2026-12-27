import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawControlStrip } from '#/components/daw/DawControlStrip';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { getStretchModeInfo } from '#/modules/Arrangement/useCases';

import { type WarpAlgorithm } from '../../stores/audioWarp';
import { type ElasticEditorTool } from '../../stores/elasticAudio';
import { getAlgorithmInfo } from '../../useCases/audioWarping/getAlgorithmInfo';

import {
    AVAILABLE_ALGORITHMS,
    AVAILABLE_STRETCH_MODES,
    TOOL_BUTTONS,
    type StretchMode,
} from './elasticEditorPanelModel';

type ElasticEditorToolbarProps = {
    clipName: string;
    trackName: string | null;
    tool: ElasticEditorTool;
    onToolClick: (tool: ElasticEditorTool) => void;
    sensitivity: number;
    onSensitivityChange: (value: number) => void;
    onDetect: () => void;
    onQuantize: () => void;
    quantizeDisabled: boolean;
    stretchMode: StretchMode;
    onStretchMode: (mode: StretchMode) => void;
    algorithm: WarpAlgorithm;
    onAlgorithm: (algorithm: WarpAlgorithm) => void;
    zoom: number;
    onZoomChange: (zoom: number) => void;
};

function ElasticTargetGroup({ clipName, trackName }: { clipName: string; trackName: string | null }): ReactElement {
    return (
        <Row
            gap={1.5}
            className="max-w-64 basis-24 grow text-[10px]"
            role="group"
            aria-label={`Editing ${clipName} on ${String(trackName)}`}
            title={`${clipName} on ${String(trackName)}`}
            data-testid="elastic-editor-target"
        >
            <span className="truncate text-foreground">{clipName}</span>
            <span className="truncate text-muted-foreground">{trackName}</span>
        </Row>
    );
}

function ElasticToolButtons({
    tool,
    onToolClick,
}: {
    tool: ElasticEditorTool;
    onToolClick: (tool: ElasticEditorTool) => void;
}): ReactElement {
    return (
        <Row
            gap={0.5}
            shrink={false}
            className="rounded-md border border-border/40 p-0.5"
            role="radiogroup"
            aria-label="Elastic tool"
        >
            {TOOL_BUTTONS.map((toolButton) => (
                <Button
                    key={toolButton.id}
                    variant={tool === toolButton.id ? 'default' : 'ghost'}
                    size="xs"
                    className="h-6 px-2"
                    aria-pressed={tool === toolButton.id}
                    data-testid={`elastic-tool-${toolButton.id}`}
                    onClick={() => onToolClick(toolButton.id)}
                >
                    {toolButton.label}
                </Button>
            ))}
        </Row>
    );
}

function ElasticSensitivityControl({
    sensitivity,
    onSensitivityChange,
}: {
    sensitivity: number;
    onSensitivityChange: (value: number) => void;
}): ReactElement {
    return (
        <Row gap={2} shrink={false}>
            <span className="text-[10px] text-muted-foreground">Sensitivity</span>
            <Slider
                value={[sensitivity * 100]}
                onValueChange={([v]) => {
                    if (v !== undefined) {
                        onSensitivityChange(v / 100);
                    }
                }}
                min={0}
                max={100}
                step={1}
                className="w-24"
                aria-label="Transient detection sensitivity"
            />
            <span className="w-8 text-right text-[10px] tabular-nums text-muted-foreground">
                {(sensitivity * 100).toFixed(0)}
            </span>
        </Row>
    );
}

function ElasticStretchSelect({
    stretchMode,
    onStretchMode,
}: {
    stretchMode: StretchMode;
    onStretchMode: (mode: StretchMode) => void;
}): ReactElement | null {
    if (AVAILABLE_STRETCH_MODES.length <= 1) {
        return null;
    }
    return (
        <Row as="label" gap={1} shrink={false} className="text-[10px] text-muted-foreground">
            Stretch
            <DawCompactSelect
                value={stretchMode}
                onChange={(e) => onStretchMode(e.target.value as StretchMode)}
                aria-label="Stretch mode"
            >
                {AVAILABLE_STRETCH_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                        {getStretchModeInfo(mode).name}
                    </option>
                ))}
            </DawCompactSelect>
        </Row>
    );
}

function ElasticAlgorithmSelect({
    algorithm,
    onAlgorithm,
}: {
    algorithm: WarpAlgorithm;
    onAlgorithm: (algorithm: WarpAlgorithm) => void;
}): ReactElement | null {
    if (AVAILABLE_ALGORITHMS.length <= 1) {
        return null;
    }
    return (
        <Row as="label" gap={1} shrink={false} className="text-[10px] text-muted-foreground">
            Algorithm
            <DawCompactSelect
                value={algorithm}
                onChange={(e) => onAlgorithm(e.target.value as WarpAlgorithm)}
                aria-label="Warp algorithm"
            >
                {AVAILABLE_ALGORITHMS.map((algo) => (
                    <option key={algo} value={algo}>
                        {getAlgorithmInfo(algo).name}
                    </option>
                ))}
            </DawCompactSelect>
        </Row>
    );
}

function ElasticZoomControl({
    zoom,
    onZoomChange,
}: {
    zoom: number;
    onZoomChange: (zoom: number) => void;
}): ReactElement {
    return (
        <Row gap={2} shrink={false} className="ml-auto text-[10px] text-muted-foreground">
            <span>Zoom</span>
            <Slider
                value={[zoom * 100]}
                onValueChange={([v]) => {
                    if (v !== undefined) {
                        onZoomChange(v / 100);
                    }
                }}
                min={25}
                max={400}
                step={25}
                className="w-20"
                aria-label="Waveform zoom"
            />
        </Row>
    );
}

export const ElasticEditorToolbar = ({
    clipName,
    trackName,
    tool,
    onToolClick,
    sensitivity,
    onSensitivityChange,
    onDetect,
    onQuantize,
    quantizeDisabled,
    stretchMode,
    onStretchMode,
    algorithm,
    onAlgorithm,
    zoom,
    onZoomChange,
}: ElasticEditorToolbarProps): ReactElement => (
    <DawControlStrip className="flex-wrap px-3 py-1.5 gap-2">
        <ElasticTargetGroup clipName={clipName} trackName={trackName} />
        <ElasticToolButtons tool={tool} onToolClick={onToolClick} />
        <ElasticSensitivityControl sensitivity={sensitivity} onSensitivityChange={onSensitivityChange} />
        <Button variant="default" size="xs" className="h-6 px-2" data-testid="elastic-detect-button" onClick={onDetect}>
            Detect
        </Button>
        <Button
            variant="default"
            size="xs"
            className="h-6 px-2"
            data-testid="elastic-quantize-button"
            onClick={onQuantize}
            disabled={quantizeDisabled}
        >
            Quantize
        </Button>
        <ElasticStretchSelect stretchMode={stretchMode} onStretchMode={onStretchMode} />
        <ElasticAlgorithmSelect algorithm={algorithm} onAlgorithm={onAlgorithm} />
        <ElasticZoomControl zoom={zoom} onZoomChange={onZoomChange} />
    </DawControlStrip>
);
