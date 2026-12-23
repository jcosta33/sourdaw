import { type ReactElement } from 'react';

import { Headphones, Piano, Upload } from 'lucide-react';

import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { ArrangeEmptyStateShell } from '../ArrangeEmptyStateShell';

import { useArrangeEmptyDrop } from './arrangeEmptyDrop';

export const EmptyArrangeOverlay = (): ReactElement => {
    const { isDragOver, handleDrop, handleDragOver, handleDragLeave } = useArrangeEmptyDrop();
    return (
        <Row
            justify="center"
            className="absolute inset-0 z-10 pointer-events-auto bg-bg-well"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <ArrangeEmptyStateShell active={isDragOver}>
                <p className="text-xs font-medium text-text-secondary">Add your first track</p>
                <Grid cols={2} gap={2} className="w-full">
                    <Button
                        variant="surface"
                        size="bare"
                        type="button"
                        onClick={() => {
                            void executeUserAppAction({ type: 'addTrack', payload: { kind: 'audio' } });
                        }}
                    >
                        <Stack align="center" gap={2} className="p-3">
                            <Headphones className="size-4 text-text-secondary" aria-hidden="true" />
                            <div className="text-center">
                                <span className="text-[11px] font-medium text-text-primary block">Audio</span>
                                <span className="text-[11px] text-text-tertiary">Record or import</span>
                            </div>
                        </Stack>
                    </Button>
                    <Button
                        variant="surface"
                        size="bare"
                        type="button"
                        onClick={() => {
                            void executeUserAppAction({ type: 'addTrack', payload: { kind: 'midi' } });
                        }}
                    >
                        <Stack align="center" gap={2} className="p-3">
                            <Piano className="size-4 text-text-secondary" aria-hidden="true" />
                            <div className="text-center">
                                <span className="text-[11px] font-medium text-text-primary block">MIDI</span>
                                <span className="text-[11px] text-text-tertiary">Keys &amp; synths</span>
                            </div>
                        </Stack>
                    </Button>
                </Grid>
                <Row
                    justify="center"
                    gap={1.5}
                    className={cn('w-full transition-colors', isDragOver ? 'text-lit' : 'text-text-tertiary')}
                >
                    <Upload className="size-3" aria-hidden="true" />
                    <span className="text-[11px]">Drop audio or MIDI files here</span>
                </Row>
            </ArrangeEmptyStateShell>
        </Row>
    );
};
