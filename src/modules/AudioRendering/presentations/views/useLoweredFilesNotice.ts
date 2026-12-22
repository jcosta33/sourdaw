import { useState } from 'react';

import { type streamExport } from '../../useCases/audioExport/streamExport';

type ExportOutput = Awaited<ReturnType<typeof streamExport>>;
export type LoweredFile = Awaited<ReturnType<ExportOutput['writeAudio']>>['lowered'][number];

type LoweredFilesNoticeState = { files: readonly LoweredFile[]; singleFile: boolean };

type ExportShape = {
    mode: 'mixdown' | 'stems';
    targets: readonly { formats: readonly unknown[] }[];
};

const NOTHING_LOWERED: LoweredFilesNoticeState = { files: [], singleFile: false };

/** What the dialog says about files turned down by the export that just finished. */
export const useLoweredFilesNotice = (open: boolean) => {
    const [notice, setNotice] = useState(NOTHING_LOWERED);
    const [wasOpen, setWasOpen] = useState(open);
    if (open !== wasOpen) {
        setWasOpen(open);
        if (open) {
            setNotice(NOTHING_LOWERED);
        }
    }

    /** Collects one export's lowered files; nothing shows until `publish`. */
    const startExport = ({ mode, targets }: ExportShape) => {
        setNotice(NOTHING_LOWERED);
        const files: LoweredFile[] = [];
        const formatCount = targets.reduce((count, target) => count + target.formats.length, 0);
        return {
            add: (lowered: readonly LoweredFile[]): void => {
                files.push(...lowered);
            },
            publish: (onNothingLowered: () => void): void => {
                setNotice({ files, singleFile: mode === 'mixdown' && formatCount === 1 });
                if (files.length === 0) {
                    onNothingLowered();
                }
            },
        };
    };

    return { notice, startExport };
};
