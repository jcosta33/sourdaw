import { notifyUser } from '#/utils/Notification/notifyUser';

/**
 * Tell the user which devices come back without the edits a teardown could not
 * read. `undefined` stands for a lost plugin with no device name.
 */
export function warnLiveStatesLost(deviceNames: ReadonlySet<string | undefined>): void {
    if (deviceNames.size === 0) {
        return;
    }
    const listed = Array.from(deviceNames).filter((name) => name !== undefined);
    if (listed.length < deviceNames.size) {
        listed.push(listed.length === 0 ? 'a plugin' : 'another plugin');
    }
    const comesBack = listed.length === 1 ? 'the plugin comes back' : 'the plugins come back';
    notifyUser(
        `Unsaved edits in ${listed.join(', ')} could not be read before unloading — ${comesBack} without them.`,
        'warning'
    );
}
