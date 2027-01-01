import { type ReactElement, useId } from 'react';

import { Plus } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { executeAddDeviceAction, getPlatformPlugins } from '#/modules/Arrangement/useCases';
import { MIDI_EFFECT_FACTORIES } from '#/modules/MIDI/useCases';

import { type Track } from '../../../../models/TrackViewTypes';
import { containContextMenuKey, containContextMenuRequest } from '../expandedChannelStrip/menuKeyboard';

import { dispatchUserMidiFxAction } from './dispatchUserMidiFxAction';

const MIDI_FX_TYPES = [
    { label: 'Arpeggiator', type: 'arp' as const },
    { label: 'Velocity', type: 'velocity' as const },
    { label: 'Probability', type: 'probability' as const },
];

/** The track's own MIDI effect slots, which only a MIDI track has. */
const MidiFxTypeChoices = ({ trackId }: { trackId: string }): ReactElement => (
    <>
        {MIDI_FX_TYPES.map((fx) => (
            <DropdownMenuItem
                key={fx.type}
                onSelect={() => {
                    void dispatchUserMidiFxAction({
                        type: 'addMidiFx',
                        payload: { trackId, fxType: fx.type, name: fx.label },
                    });
                }}
            >
                {fx.label}
            </DropdownMenuItem>
        ))}
    </>
);

const AddEffectChoices = ({ track }: { track: Track }): ReactElement => {
    const effectsLabelId = useId();
    const midiEffectsLabelId = useId();
    return (
        <>
            <DropdownMenuGroup aria-labelledby={effectsLabelId}>
                <DropdownMenuLabel id={effectsLabelId}>Effects</DropdownMenuLabel>
                {getPlatformPlugins().map((plugin) => (
                    <DropdownMenuItem
                        key={plugin.id}
                        onSelect={() => {
                            void executeAddDeviceAction(track.id, plugin.id);
                        }}
                    >
                        {plugin.name}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-labelledby={midiEffectsLabelId}>
                <DropdownMenuLabel id={midiEffectsLabelId}>MIDI effects</DropdownMenuLabel>
                {track.kind === 'midi' ? <MidiFxTypeChoices trackId={track.id} /> : null}
                {MIDI_EFFECT_FACTORIES.map((fx) => (
                    <DropdownMenuItem
                        key={fx.id}
                        onSelect={() => {
                            void executeAddDeviceAction(track.id, fx.name);
                        }}
                    >
                        {fx.name}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuGroup>
        </>
    );
};

/** The heading's plus key. Its list opens in a portal, so the column it stands in cannot cut it off. */
export const InsertsAddMenu = ({ track }: { track: Track }): ReactElement => (
    <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
            <Button
                variant="bare"
                size="bare"
                type="button"
                data-insert-add=""
                className="absolute -top-1.5 right-0 z-10 size-6 items-start justify-end pt-[8.5px] text-text-tertiary hover:text-text-primary focus-visible:ring-0 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid"
                aria-label={`Add effect to ${track.name}`}
                title={`Add effect to ${track.name}`}
                onClick={(event) => event.stopPropagation()}
                onContextMenu={containContextMenuRequest}
                onKeyDown={containContextMenuKey}
            >
                <Plus className="size-[11px]" aria-hidden="true" />
            </Button>
        </DropdownMenuTrigger>
        {/* A portal still bubbles to the strip, which must not act on what happens in the list. */}
        <DropdownMenuContent
            align="end"
            onClick={(event) => event.stopPropagation()}
            onContextMenu={containContextMenuRequest}
        >
            <AddEffectChoices track={track} />
        </DropdownMenuContent>
    </DropdownMenu>
);
