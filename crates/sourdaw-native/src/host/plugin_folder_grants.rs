//! Plugin folders the user picked, beyond the platform's own.
//!
//! A grant is born only from a folder the user chose in a native folder dialog
//! the desktop shell's main process opened: the shell hands the dialog's result
//! straight to [`grant_at`] through a command withheld from the renderer. A
//! path a page sends over IPC is never a grant, so a renderer cannot widen what
//! the scan and the loader will execute by asking.
//!
//! The file this persists to is not authority. Every stored grant re-runs the
//! pick validator against the filesystem as it is now, each time a policy is
//! built, and has to resolve to exactly the path that was granted. A folder that
//! has since gone missing, been replaced by a symbolic link, or come to resolve
//! somewhere else is reported unavailable and grants nothing; it stays in the
//! file because an unplugged drive comes back, and only an explicit revoke
//! removes it.
//!
//! The file lives in the private native state directory, which no file command resolves
//! into and no project or collaborator writes, so its only writer is this module.
//! It is read fresh on every policy construction rather than cached: the scan
//! runs in a separate utility process with its own addon instance, and it has to
//! see a grant the main process wrote a moment ago.

mod grants;
mod refusal;
mod store;
mod validation;

#[cfg(test)]
pub(crate) mod test_support;
#[cfg(test)]
mod tests;

pub use refusal::PluginFolderRefusal;

pub(crate) use validation::{validate_folder, ForbiddenRoots, ForbiddenRootsError};

#[cfg(test)]
pub(crate) use store::with_store_location_for_test;
pub(crate) use store::{production_store_location, MAX_PLUGIN_FOLDER_GRANTS};

pub(crate) use grants::{
    grant_at, list_at, plugin_code_roots, plugin_code_roots_at, revoke_at, valid_grants_at,
    GrantStatus,
};
