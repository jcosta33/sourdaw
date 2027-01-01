#ifndef DESKTOP_GRAND_BOULE_RETURN_CHANNEL_H
#define DESKTOP_GRAND_BOULE_RETURN_CHANNEL_H

#include <fcntl.h>
#include <unistd.h>

enum ReturnChannelArm { ReturnChannelUnavailable, ReturnChannelNonblockingFailure, ReturnChannelSignalSafetyFailure, ReturnChannelArmed };
enum ReturnChannelWrite { ReturnChannelDropped, ReturnChannelSent };
enum { ReturnChannelFD = 3 };

static inline enum ReturnChannelArm armChannel(int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0) {
        return ReturnChannelUnavailable;
    }
    if (fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        return ReturnChannelNonblockingFailure;
    }
    if (fcntl(fd, F_SETNOSIGPIPE, 1) < 0) {
        return ReturnChannelSignalSafetyFailure;
    }
    return ReturnChannelArmed;
}

static inline enum ReturnChannelArm armReturnChannel(void) {
    return armChannel(ReturnChannelFD);
}

static inline enum ReturnChannelWrite writeChannel(int fd, enum ReturnChannelArm arm, const char *marker, size_t size) {
    if (arm != ReturnChannelArmed) {
        return ReturnChannelDropped;
    }
    return write(fd, marker, size) == (ssize_t)size ? ReturnChannelSent : ReturnChannelDropped;
}

static inline enum ReturnChannelWrite returnChannelEntered(enum ReturnChannelArm arm) {
    return writeChannel(ReturnChannelFD, arm, "entered\n", sizeof("entered\n") - 1);
}

static inline enum ReturnChannelWrite returnChannelReturned(enum ReturnChannelArm arm) {
    return writeChannel(ReturnChannelFD, arm, "returned\n", sizeof("returned\n") - 1);
}

#endif
