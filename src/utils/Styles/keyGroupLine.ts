/**
 * The line round a group of keys that are one control. It is a border, which forced colours draw by themselves,
 * with 1px inside it, so a chosen key's fill stands 2px in from the group's outer edge on all four sides. The
 * corners are 4px outside and 3px on each key, set from here as a variant so that it beats the key's own.
 */
export const KEY_GROUP_LINE_CLASS_NAME = 'rounded-sm border border-edge-sheet p-px *:rounded-[3px]';
