import { type ReactElement } from 'react';

import { Headphones, Piano, Upload } from 'lucide-react';

import { Grid, Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { ArrangeEmptyStateShell } from '../ArrangeEmptyStateShell';

import { useArrangeEmptyDrop } from './arrangeEmptyDrop';

export const EmptyArrangeOverlay = (): ReactElement => {
    const { isDragOver, handleDrop, handleDragOver, handleDragLeave } = useArrangeEmptyDrop();
    return (
        <Row
            justify="center"
            className="absolute inset-0 z-10 pointer-events-auto"
            style={{
                background:
                    'radial-gradient(ellipse at 50% 40%, rgba(217,119,6,0.05) 0%, rgba(0,0,0,0) 55%), var(--color-surface-base)',
            }}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <ArrangeEmptyStateShell active={isDragOver}>
                <p className="text-xs font-medium text-muted-foreground/60">Add your first track</p>
                <Grid cols={2} gap={2} className="w-full">
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="group flex flex-col items-center gap-2 p-3 rounded-xl border border-border/30 bg-surface-base/50 hover:bg-[var(--color-accent-cyan)]/10 hover:border-[var(--color-accent-cyan)]/30 transition-all cursor-pointer"
                        onClick={() => {
                            void executeUserAppAction({ type: 'addTrack', payload: { kind: 'audio' } });
                        }}
                    >
                        <Row
                            justify="center"
                            className="size-8 rounded-lg bg-[var(--color-accent-cyan)]/15 group-hover:bg-[var(--color-accent-cyan)]/25 transition-colors"
                        >
                            <Headphones className="size-4 text-[var(--color-accent-cyan)]" aria-hidden="true" />
                        </Row>
                        <div className="text-center">
                            <span className="text-[11px] font-medium text-foreground/80 block">Audio</span>
                            <span className="text-[9px] text-muted-foreground/40">Record or import</span>
                        </div>
                    </Button>
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="group flex flex-col items-center gap-2 p-3 rounded-xl border border-border/30 bg-surface-base/50 hover:bg-[var(--color-accent-lavender)]/10 hover:border-[var(--color-accent-lavender)]/30 transition-all cursor-pointer"
                        onClick={() => {
                            void executeUserAppAction({ type: 'addTrack', payload: { kind: 'midi' } });
                        }}
                    >
                        <Row
                            justify="center"
                            className="size-8 rounded-lg bg-[var(--color-accent-lavender)]/15 group-hover:bg-[var(--color-accent-lavender)]/25 transition-colors"
                        >
                            <Piano className="size-4 text-[var(--color-accent-lavender)]" aria-hidden="true" />
                        </Row>
                        <div className="text-center">
                            <span className="text-[11px] font-medium text-foreground/80 block">MIDI</span>
                            <span className="text-[9px] text-muted-foreground/40">Keys &amp; synths</span>
                        </div>
                    </Button>
                </Grid>
                <div
                    className={`flex items-center gap-1.5 px-3 py-2 rounded-lg border border-dashed transition-all w-full justify-center ${
                        isDragOver
                            ? 'border-[var(--color-accent-orange)] text-[var(--color-accent-orange)]'
                            : 'border-border/25 text-muted-foreground/35'
                    }`}
                >
                    <Upload className="size-3" aria-hidden="true" />
                    <span className="text-[10px]">Drop audio or MIDI files here</span>
                </div>
            </ArrangeEmptyStateShell>
        </Row>
    );
};
