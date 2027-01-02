import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';

import { resetPreferences } from '../../useCases/resetPreferences';

type ResetDefaultsQuestionProps = {
    open: boolean;
    onClose: () => void;
};

export const ResetDefaultsQuestion = ({ open, onClose }: ResetDefaultsQuestionProps): ReactElement => (
    <Dialog
        open={open}
        onOpenChange={(isOpen) => {
            if (!isOpen) {
                onClose();
            }
        }}
    >
        <DialogContent
            role="alertdialog"
            showCloseButton={false}
            className="w-[380px] gap-0 overflow-y-auto px-6 pt-5 pb-6 sm:max-w-[380px]"
        >
            <DialogTitle className="text-xl leading-[26px]">Reset Defaults?</DialogTitle>
            <DialogDescription className="mt-2 mb-5 text-[13px] leading-[19px] text-balance text-text-secondary">
                General, Appearance, the processing profile, MIDI channel and velocity, minimap height and transient
                detection sensitivity go back to their defaults, and Sourdaw may ask about a hosted AI provider again.
                Devices, plugin folders, AI settings and shortcuts stay as they are.
            </DialogDescription>
            <Row data-slot="dialog-footer" justify="end" gap={3}>
                <Button lamp={false} onClick={onClose}>
                    Cancel
                </Button>
                <Button
                    variant="primary"
                    onClick={() => {
                        resetPreferences();
                        onClose();
                    }}
                >
                    Reset
                </Button>
            </Row>
        </DialogContent>
    </Dialog>
);
