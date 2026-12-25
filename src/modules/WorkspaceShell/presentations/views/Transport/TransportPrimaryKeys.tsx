import { type ReactElement } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { togglePlayback, stopPlayback, toggleRecording } from '#/modules/Transport/useCases';
import { cn } from '#/utils/Styles/cn';

import { PlayGlyph, RecordGlyph, StopGlyph } from './TransportGlyphs';

type TransportPrimaryKeysProps = {
    isPlaying: boolean;
    isRecording: boolean;
    isAudioRecording: boolean;
    anyTrackArmed: boolean;
};

const getRecordKeyHint = (isRecording: boolean, anyTrackArmed: boolean): string => {
    if (isRecording) {
        return 'Stop Recording';
    }
    if (anyTrackArmed) {
        return 'Record (tracks armed)';
    }
    return 'Record';
};

export const TransportPrimaryKeys = ({
    isPlaying,
    isRecording,
    isAudioRecording,
    anyTrackArmed,
}: TransportPrimaryKeysProps): ReactElement => (
    <Row gap={2} shrink={false} className="transport-bar__primary">
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton size="transport" aria-label="Stop" onClick={stopPlayback} data-testid="transport-stop">
                    <StopGlyph />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>Stop (Esc)</TooltipContent>
        </Tooltip>

        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={isPlaying}
                    variant="primary"
                    size="transport-play"
                    aria-label={isPlaying ? 'Pause' : 'Play'}
                    onClick={togglePlayback}
                    data-onboarding="transport-play"
                    data-testid="transport-play"
                >
                    <PlayGlyph playing={isPlaying} />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{isPlaying ? 'Pause' : 'Play'} (Space)</TooltipContent>
        </Tooltip>

        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={isRecording}
                    variant="record"
                    size="transport"
                    aria-label={isRecording ? 'Stop recording' : 'Record'}
                    aria-pressed={isRecording}
                    onClick={toggleRecording}
                    data-testid="transport-record"
                    className={cn(!isRecording && anyTrackArmed && 'ring-1 ring-state-danger focus-visible:ring-1')}
                >
                    <RecordGlyph recording={isRecording || isAudioRecording} />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{getRecordKeyHint(isRecording, anyTrackArmed)} (R)</TooltipContent>
        </Tooltip>
    </Row>
);
