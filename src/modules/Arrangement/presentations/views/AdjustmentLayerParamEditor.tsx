import { type ReactElement } from 'react';

import { X } from 'lucide-react';

import { SIGNAL_TEXT_CLASS, signalColorStyle } from '#/components/daw/signalTintStyle';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent } from '#/components/ui/dialog';
import { Slider } from '#/components/ui/slider';
import { cn } from '#/utils/Styles/cn';

import { EFFECT_PRESETS, type AdjustmentLayer, type AdjustmentParameter } from '../../stores/adjustmentLayer';

type AdjustmentLayerParamEditorProps = {
    layer: AdjustmentLayer;
    onClose: () => void;
    onSetParameter: (paramName: string, value: number) => void;
    onSetMix: (mix: number) => void;
};

type AdjustmentLayerParamSliderProps = {
    preset: AdjustmentParameter;
    current: AdjustmentParameter;
    onSetParameter: (paramName: string, value: number) => void;
};

function AdjustmentLayerParamSlider({
    preset,
    current,
    onSetParameter,
}: AdjustmentLayerParamSliderProps): ReactElement {
    return (
        <div>
            <Row justify="between" className="mb-1 text-[11px]">
                <span className="font-medium">{preset.name}</span>
                <span className="text-text-tertiary">
                    {current.value.toFixed(2)}
                    {preset.unit}
                </span>
            </Row>
            <Slider
                aria-label={preset.name}
                min={preset.min}
                max={preset.max}
                step={(preset.max - preset.min) / 200}
                value={[current.value]}
                onValueChange={(values: number[]) => {
                    const next = values[0];
                    if (typeof next === 'number') {
                        onSetParameter(preset.name, next);
                    }
                }}
            />
        </div>
    );
}

export const AdjustmentLayerParamEditor = ({
    layer,
    onClose,
    onSetParameter,
    onSetMix,
}: AdjustmentLayerParamEditorProps): ReactElement => {
    const presetParams = EFFECT_PRESETS[layer.effectType];
    const paramByName = new Map(layer.parameters.map((p) => [p.name, p]));

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
        >
            <DialogContent
                showCloseButton={false}
                aria-modal="true"
                aria-label={`Adjustment Layer: ${layer.name}`}
                className="w-[380px] sm:max-w-[380px]"
            >
                <Row justify="between">
                    <div>
                        <div
                            className={cn('text-xs font-medium', SIGNAL_TEXT_CLASS)}
                            style={signalColorStyle(layer.color)}
                        >
                            {layer.name}
                        </div>
                        <div className="text-[11px] uppercase tracking-wider text-text-tertiary">
                            {layer.effectType}
                        </div>
                    </div>
                    <Button variant="ghost" size="icon-xs" type="button" onClick={onClose} aria-label="Close inspector">
                        <X />
                    </Button>
                </Row>

                <div>
                    <div className="mb-1 text-[11px] font-medium text-text-tertiary">Mix</div>
                    <Slider
                        aria-label="Mix"
                        min={0}
                        max={1}
                        step={0.01}
                        value={[layer.mix]}
                        onValueChange={(values: number[]) => {
                            const next = values[0];
                            if (typeof next === 'number') {
                                onSetMix(next);
                            }
                        }}
                    />
                </div>

                <Stack gap={2}>
                    {presetParams.map((preset) => {
                        const current = paramByName.get(preset.name) ?? preset;
                        return (
                            <AdjustmentLayerParamSlider
                                key={preset.name}
                                preset={preset}
                                current={current}
                                onSetParameter={onSetParameter}
                            />
                        );
                    })}
                </Stack>
            </DialogContent>
        </Dialog>
    );
};
