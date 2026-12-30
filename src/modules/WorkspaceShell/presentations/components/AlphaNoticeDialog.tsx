import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';
import { cn } from '#/utils/Styles/cn';
import { LIFTED_SURFACE_CLASS_NAME } from '#/utils/UI/liftedSurface';

import { PROJECT_LINKS } from '../../models/ProjectLinks';

import { SourdawLogo } from './SourdawLogo';

export type AlphaNoticeDialogProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
};

export const AlphaNoticeDialog = ({ open, onOpenChange }: AlphaNoticeDialogProps): ReactElement => {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                frame="none"
                showCloseButton={false}
                overlayClassName="bg-dim backdrop-blur-none"
                className={cn(
                    'w-[460px] sm:max-w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto justify-items-center gap-0 p-8 text-center',
                    LIFTED_SURFACE_CLASS_NAME
                )}
            >
                <SourdawLogo className="size-22" paused />
                <DialogTitle className="mt-3.5 text-heading leading-[30px] text-text-primary">
                    Welcome to the Test Kitchen
                </DialogTitle>
                <p className="mt-1 text-xs leading-[15px] text-text-tertiary">Alpha Version 0.1.0</p>
                <DialogDescription className="mt-4.5 text-[13px] leading-5 text-pretty text-text-secondary">
                    This app is in early alpha. This might be overproofed, and features will change. If you have
                    questions or feedback, start a GitHub Discussion. Please report bugs in GitHub Discussions.
                </DialogDescription>

                <Button
                    variant="primary"
                    type="button"
                    fullWidth
                    className="mt-6 h-10"
                    onClick={() => {
                        onOpenChange(false);
                    }}
                >
                    Let me cook
                </Button>
                <div className="mt-2 grid w-full grid-cols-2 gap-2">
                    <Button asChild>
                        <a href={PROJECT_LINKS.discussions} target="_blank" rel="noopener noreferrer">
                            Discussions
                        </a>
                    </Button>
                    <Button asChild>
                        <a href={PROJECT_LINKS.bugReport} target="_blank" rel="noopener noreferrer">
                            Report a bug
                        </a>
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    );
};
