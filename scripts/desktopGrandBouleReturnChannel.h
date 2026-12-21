#ifndef DESKTOP_GRAND_BOULE_RETURN_CHANNEL_H
#define DESKTOP_GRAND_BOULE_RETURN_CHANNEL_H

#include <fcntl.h>
#include <unistd.h>

enum ReturnChannelArm { ReturnChannelUnavailable, ReturnChannelNonblockingFailure, ReturnChannelSignalSafetyFailure, ReturnChannelArmed };
enum ReturnChannelWrite { ReturnChannelDropped, ReturnChannelSent };
enum { ReturnChannelFD = 3 };

static enum ReturnChannelArm armReturnChannel(void) {
    int flags = fcntl(ReturnChannelFD, F_GETFL);
    if (flags < 0) {
        return ReturnChannelUnavailable;
    }
    if (fcntl(ReturnChannelFD, F_SETFL, flags | O_NONBLOCK) < 0) {
        return ReturnChannelNonblockingFailure;
    }
    if (fcntl(ReturnChannelFD, F_SETNOSIGPIPE, 1) < 0) {
        return ReturnChannelSignalSafetyFailure;
    }
    return ReturnChannelArmed;
}

static enum ReturnChannelWrite writeReturnChannel(enum ReturnChannelArm arm, const char *marker, size_t size) {
    if (arm != ReturnChannelArmed) {
        return ReturnChannelDropped;
    }
    return write(ReturnChannelFD, marker, size) == (ssize_t)size ? ReturnChannelSent : ReturnChannelDropped;
}

static enum ReturnChannelWrite returnChannelEntered(enum ReturnChannelArm arm) {
    return writeReturnChannel(arm, "entered\n", sizeof("entered\n") - 1);
}

static enum ReturnChannelWrite returnChannelReturned(enum ReturnChannelArm arm) {
    return writeReturnChannel(arm, "returned\n", sizeof("returned\n") - 1);
}

#endif
