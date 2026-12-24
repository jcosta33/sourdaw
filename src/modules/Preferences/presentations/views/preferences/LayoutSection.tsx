import { type ReactElement } from 'react';

import { LayoutTemplate } from 'lucide-react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { PreferencesPage } from '../PreferencesPage';
import { FieldGroup } from '../preferencesShared';

import type { Preferences } from '../../../models/Preferences';

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

export const LayoutSection = ({ prefs, update }: SectionProps): ReactElement => (
    <PreferencesPage icon={<LayoutTemplate className="size-4" />} title="Layout">
        <FieldGroup label="Panel Placement">
            <p className="text-caption text-muted-foreground mb-3 leading-relaxed">
                Choose whether each side-panel docks to the left or right edge of the screen.
            </p>
            <Stack gap={4}>
                <Row justify="between">
                    <span className="text-xs text-foreground">Browser (Sidebar)</span>
                    <DawKeySlot>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementSidebar === 'left'}
                            onClick={() => update({ panelPlacementSidebar: 'left' })}
                        >
                            Left
                        </Button>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementSidebar === 'right'}
                            onClick={() => update({ panelPlacementSidebar: 'right' })}
                        >
                            Right
                        </Button>
                    </DawKeySlot>
                </Row>

                <Row justify="between">
                    <span className="text-xs text-foreground">Inspector</span>
                    <DawKeySlot>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementInspector === 'left'}
                            onClick={() => update({ panelPlacementInspector: 'left' })}
                        >
                            Left
                        </Button>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementInspector === 'right'}
                            onClick={() => update({ panelPlacementInspector: 'right' })}
                        >
                            Right
                        </Button>
                    </DawKeySlot>
                </Row>

                <Row justify="between">
                    <span className="text-xs text-foreground">Chat Panel</span>
                    <DawKeySlot>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementChat === 'left'}
                            onClick={() => update({ panelPlacementChat: 'left' })}
                        >
                            Left
                        </Button>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementChat === 'right'}
                            onClick={() => update({ panelPlacementChat: 'right' })}
                        >
                            Right
                        </Button>
                    </DawKeySlot>
                </Row>

                <Row justify="between">
                    <span className="text-xs text-foreground">AI Generation</span>
                    <DawKeySlot>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementAi === 'left'}
                            onClick={() => update({ panelPlacementAi: 'left' })}
                        >
                            Left
                        </Button>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-pressed={prefs.panelPlacementAi === 'right'}
                            onClick={() => update({ panelPlacementAi: 'right' })}
                        >
                            Right
                        </Button>
                    </DawKeySlot>
                </Row>
            </Stack>
        </FieldGroup>
    </PreferencesPage>
);
