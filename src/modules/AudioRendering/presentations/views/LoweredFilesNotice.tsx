import { type ReactElement, useEffect, useRef } from 'react';

import { Info } from 'lucide-react';

import { Row, Stack } from '#/components/layout';

import { formatLoweredAmount } from './formatLoweredAmount';
import { type LoweredFile } from './useLoweredFilesNotice';

type LoweredFilesNoticeProps = {
    files: readonly LoweredFile[];
    singleFile: boolean;
    sharedGain: boolean;
    writtenCount: number;
};

const summarize = ({ files, singleFile, sharedGain, writtenCount }: LoweredFilesNoticeProps): string | null => {
    const [first] = files;
    if (!first) {
        return null;
    }
    if (singleFile) {
        return `This export was turned down by ${formatLoweredAmount(first.gain)} so its peaks don't clip.`;
    }
    if (files.length === 1) {
        return "1 file was turned down so its peaks don't clip.";
    }
    if (!sharedGain) {
        return `${files.length} files were turned down so their peaks don't clip.`;
    }
    // A float WAV or a loudness-normalised file beside them is not turned down, so "all" is not always true.
    let counted = `${files.length} files`;
    if (files.length === writtenCount) {
        counted = `All ${counted}`;
    }
    return `${counted} were turned down by ${formatLoweredAmount(first.gain)} so their peaks don't clip. Their balance is unchanged.`;
};

export const LoweredFilesNotice = (props: LoweredFilesNoticeProps): ReactElement => {
    const { files, singleFile } = props;
    const noticeRef = useRef<HTMLDivElement>(null);

    // The notice sits below the fold of the dialog body; a new list is brought into view once.
    useEffect(() => {
        if (files.length > 0) {
            noticeRef.current?.scrollIntoView({ block: 'nearest' });
        }
    }, [files]);

    return (
        <Stack
            ref={noticeRef}
            gap={1}
            shrink={false}
            className={files.length === 0 ? 'sr-only' : 'relative pl-[26px] text-xs leading-4 text-text-secondary'}
        >
            {files.length > 0 ? (
                <Info className="absolute top-0 left-0 size-4 text-accent-amber" aria-hidden="true" />
            ) : null}
            <Stack
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-testid="export-lowered-summary"
                className="text-foreground"
            >
                {summarize(props)}
            </Stack>
            {files.length > 0 ? (
                <>
                    {singleFile ? null : (
                        // Chromium puts a scroller with nothing focusable inside into the tab order, so no tabIndex.
                        <ul
                            aria-label="Files turned down"
                            className="max-h-32 overflow-y-auto px-1.5 py-1 text-foreground"
                        >
                            {files.map((file) => (
                                <Row as="li" key={file.fileName} justify="between" gap={3}>
                                    <span className="min-w-0 break-all">{file.fileName}</span>
                                    <span className="shrink-0 font-mono">{formatLoweredAmount(file.gain)}</span>
                                </Row>
                            ))}
                        </ul>
                    )}
                    <p>
                        To keep the original level, export a 32-bit WAV with loudness set to As mixed.
                    </p>
                </>
            ) : null}
        </Stack>
    );
};
