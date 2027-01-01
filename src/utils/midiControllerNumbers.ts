/**
 * Controller numbers whose meaning is not "a value per controller": the
 * registered-parameter family (RPN and NRPN selects, Data Entry, Data
 * Increment and Decrement) and the channel-mode band. Named once because the
 * MIDI module's parameter state machine and the live-playback chase that
 * restores a hosted instrument's state must agree on which controllers are in
 * each set.
 */

export const CC_DATA_ENTRY_MSB = 6;
export const CC_DATA_ENTRY_LSB = 38;
export const CC_DATA_INCREMENT = 96;
export const CC_DATA_DECREMENT = 97;
export const CC_NRPN_LSB = 98;
export const CC_NRPN_MSB = 99;
export const CC_RPN_LSB = 100;
export const CC_RPN_MSB = 101;

/**
 * The first channel-mode message (MIDI 1.0 Table 3): 120 and above address the
 * channel itself and are events, never state.
 */
export const FIRST_CHANNEL_MODE_CONTROLLER = 120;

/** Channel-mode Reset All Controllers: returns controllers to their RP-015 values. */
export const CC_RESET_ALL_CONTROLLERS = 121;

/** The relative steps: applying one twice moves the value twice. */
export const RELATIVE_STEP_CONTROLLERS: readonly number[] = [CC_DATA_INCREMENT, CC_DATA_DECREMENT];

/** Every controller that selects or writes a registered parameter. */
export const REGISTERED_PARAMETER_CONTROLLERS: readonly number[] = [
    CC_NRPN_MSB,
    CC_NRPN_LSB,
    CC_RPN_MSB,
    CC_RPN_LSB,
    CC_DATA_ENTRY_MSB,
    CC_DATA_ENTRY_LSB,
    ...RELATIVE_STEP_CONTROLLERS,
];
