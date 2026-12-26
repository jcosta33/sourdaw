import { updateWorkspaceState } from '../../../repositories/updateWorkspaceState';
import { type ChannelStripWidth } from '../../workspaceQueries/helpers';

export const setChannelStripWidth = (width: ChannelStripWidth): void => {
    updateWorkspaceState({ channelStripWidth: width });
};
