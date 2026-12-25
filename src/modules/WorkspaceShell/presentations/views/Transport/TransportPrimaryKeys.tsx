import { type ReactElement } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { LED } from '#/components/daw/LED';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { togglePlayback, stopPlayback, toggleRecording } from '#/modules/Transport/useCases';
import { cn } from '#/utils/Styles/cn';

import { PAUSE_GLYPH, PLAY_GLYPH, RecordGlyph, StopGlyph, TransportGlyph } from './TransportGlyphs';

type TransportPrimaryKeysProps = {
    isPlaying: boolean;
    isRecording: boolean;
    isAudioRecording: boolean;
    anyTrackArmed: boolean;
};

export const TransportPrimaryKeys = ({
    isPlaying,
    isRecording,
    isAudioRecording,
    anyTrackArmed,
}: TransportPrimaryKeysProps): ReactElement => {
    const recordButtonLabel = (): string => {
        if (isRecording) {
            return 'Stop Recording';
        }
        if (anyTrackArmed) {
            return 'Record (tracks armed)';
        }
        return 'Record';
    };

    return (
        <>
            <Tooltip>
                <TooltipTrigger asChild>
                    <LatchButton
                        active={isPlaying}
                        variant="primary"
                        size="icon"
                        aria-label={isPlaying ? 'Pause' : 'Play'}
                        onClick={togglePlayback}
                        data-onboarding="transport-play"
                        data-testid="transport-play"
                    >
                        <TransportGlyph path={isPlaying ? PAUSE_GLYPH : PLAY_GLYPH} />
                    </LatchButton>
                </TooltipTrigger>
                <TooltipContent>{isPlaying ? 'Pause' : 'Play'} (Space)</TooltipContent>
            </Tooltip>

            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant="default"
                        size="icon-transport"
                        aria-label="Stop"
                        onClick={stopPlayback}
                        data-testid="transport-stop"
                    >
                        <StopGlyph />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>Stop (Esc)</TooltipContent>
            </Tooltip>

            <Tooltip>
                <TooltipTrigger asChild>
                    <LatchButton
                        active={isRecording}
                        variant="record"
                        size="icon"
                        aria-label={isRecording ? 'Stop recording' : 'Record'}
                        aria-pressed={isRecording}
                        onClick={toggleRecording}
                        data-testid="transport-record"
                        className={cn(!isRecording && anyTrackArmed && 'ring-1 ring-state-danger focus-visible:ring-1')}
                    >
                        <RecordGlyph recording={isRecording} />
                    </LatchButton>
                </TooltipTrigger>
                <TooltipContent>{recordButtonLabel()} (R)</TooltipContent>
            </Tooltip>
            <LED on={isAudioRecording} variant="red" size="sm" />
        </>
    );
};
