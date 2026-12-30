import { type ReactElement, useState, useEffect, useRef } from 'react';

import { Loader2, Sparkles, GraduationCap } from 'lucide-react';

import { DawDialogBody } from '#/components/daw/DawDialogBody';
import { DawDialogFooter } from '#/components/daw/DawDialogFooter';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Row } from '#/components/layout';
import { SafeMarkdown } from '#/components/SafeMarkdown';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '#/components/ui/dialog';
import { logger } from '#/infra/logger/appLogger';
import { explainMixHealthReport, mixHealthAnalysis } from '#/modules/AiRuntime/useCases';

function describeFailure(error: unknown, fallback: string): string {
    return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

type MixHealthOutcome =
    | { kind: 'analyzing' }
    | { kind: 'error'; message: string }
    | { kind: 'report'; text: string };

function describeAnalysisDetail(outcome: MixHealthOutcome): string {
    switch (outcome.kind) {
        case 'analyzing':
            return 'Generating a fresh read on the current mix';
        case 'error':
            return 'Analysis failed';
        case 'report':
            return 'Mentor report';
    }
}

type MixHealthDialogProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
};

export const MixHealthDialog = ({ open, onOpenChange }: MixHealthDialogProps): ReactElement => {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            {open ? <MixHealthDialogContent onOpenChange={onOpenChange} /> : null}
        </Dialog>
    );
};

type MixHealthDialogContentProps = {
    onOpenChange: (open: boolean) => void;
};

const MixHealthDialogContent = ({ onOpenChange }: MixHealthDialogContentProps): ReactElement => {
    const [isAnalyzing, setIsAnalyzing] = useState(true);
    const [outcome, setOutcome] = useState<MixHealthOutcome>({ kind: 'analyzing' });
    const eli5ControllerRef = useRef<AbortController | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        let streamedReport = '';

        const runAnalysis = async () => {
            try {
                await mixHealthAnalysis({
                    signal: controller.signal,
                    onToken: (token) => {
                        if (controller.signal.aborted) {
                            return;
                        }
                        streamedReport += token;
                        setOutcome({ kind: 'report', text: streamedReport });
                    },
                });
            } catch (error) {
                if (!controller.signal.aborted) {
                    logger.warn('Mix health analysis failed:', error);
                    setOutcome({
                        kind: 'error',
                        message: describeFailure(error, 'Error generating mix health report.'),
                    });
                }
            } finally {
                if (!controller.signal.aborted) {
                    setIsAnalyzing(false);
                }
            }
        };

        void runAnalysis();
        return () => {
            controller.abort();
            eli5ControllerRef.current?.abort();
        };
    }, []);

    const handleELI5 = async () => {
        if (isAnalyzing || outcome.kind !== 'report') {
            return;
        }

        setIsAnalyzing(true);
        const controller = new AbortController();
        eli5ControllerRef.current = controller;
        const originalReport = outcome.text;
        let nextReport = `${originalReport}\n\n---\n\n### ELI5 Translation\n\n`;
        setOutcome({ kind: 'report', text: nextReport });

        try {
            await explainMixHealthReport({
                report: originalReport,
                onToken: (token) => {
                    if (controller.signal.aborted) {
                        return;
                    }
                    nextReport += token;
                    setOutcome({ kind: 'report', text: nextReport });
                },
                signal: controller.signal,
            });
        } catch (error) {
            if (!controller.signal.aborted) {
                logger.warn('ELI5 generation failed:', error);
                nextReport += `\n[${describeFailure(error, 'Error generating ELI5 explanation')}]`;
                setOutcome({ kind: 'report', text: nextReport });
            }
        } finally {
            if (eli5ControllerRef.current === controller) {
                eli5ControllerRef.current = null;
            }
            if (!controller.signal.aborted) {
                setIsAnalyzing(false);
            }
        }
    };

    return (
        <DialogContent className="max-w-2xl gap-0 overflow-hidden p-0 text-foreground">
            <DialogTitle className="sr-only">AI Music Mentor: Mix Health</DialogTitle>
            <DawHeaderBand
                className="px-4 py-3"
                startSlot={<Sparkles className="size-3.5 text-[var(--color-accent-lavender)]" />}
                title="AI Music Mentor: Mix Health"
                titleClassName="text-[11px] text-foreground normal-case tracking-normal"
            />

            <DawDialogBody scrollable className="min-h-[200px] max-h-[500px] px-4 py-4 text-sm leading-relaxed">
                <DawDialogSection title="Analysis" detail={describeAnalysisDetail(outcome)}>
                    {outcome.kind === 'report' ? (
                        <div className="prose prose-invert prose-sm max-w-none">
                            <SafeMarkdown>{outcome.text}</SafeMarkdown>
                        </div>
                    ) : null}

                    {outcome.kind === 'error' ? (
                        <p role="alert" className="whitespace-pre-wrap text-destructive">
                            {outcome.message}
                        </p>
                    ) : null}

                    {isAnalyzing ? (
                        <Row gap={2} className="pt-4 text-muted-foreground">
                            <Loader2 className="size-4 animate-spin" />
                            <span>Mentor is thinking...</span>
                        </Row>
                    ) : null}
                </DawDialogSection>
            </DawDialogBody>

            <DawDialogFooter>
                <Button
                    variant="default"
                    size="sm"
                    onClick={handleELI5}
                    disabled={isAnalyzing || outcome.kind !== 'report'}
                    className="bg-[var(--color-accent-lavender)]/10 text-[var(--color-accent-lavender)] hover:bg-[var(--color-accent-lavender)]/20"
                >
                    <GraduationCap className="size-4 mr-2" />
                    Explain Like I'm 5
                </Button>
                <Button variant="default" size="sm" onClick={() => onOpenChange(false)}>
                    Close
                </Button>
            </DawDialogFooter>
        </DialogContent>
    );
};
