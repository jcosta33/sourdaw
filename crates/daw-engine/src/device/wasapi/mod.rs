//! The Windows device layer: IAudioClient3 shared low-latency by
//! default, WASAPI Exclusive as an explicit opt-in, no ASIO.
//!
//! The pure half — period arithmetic, the format ladder, the HRESULT
//! taxonomy, the exclusive-degrade decision — is compiled and tested on every
//! host. The COM plumbing that carries those decisions to WASAPI only
//! compiles for Windows.

pub(crate) mod policy;

#[cfg(any(windows, test))]
mod clock;

#[cfg(any(windows, test))]
mod transaction;

#[cfg(windows)]
pub(crate) mod backend;

#[cfg(windows)]
pub(crate) mod devices;
