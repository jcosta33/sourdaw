/** The box the view tabs and the Kits key each put their content in. */
export const getSequenceBoxId = (deviceId: string): string => `toaster-sequence-box-${deviceId}`;

/** The id prefix of the view tabs, which the box names itself by while a view shows. */
export const getViewTabPrefix = (deviceId: string): string => `toaster-view-${deviceId}`;
