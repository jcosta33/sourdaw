#[cfg(all(unix, not(target_os = "macos")))]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(all(unix, not(target_os = "macos")))]
pub use linux::LoadedModule;
#[cfg(target_os = "macos")]
pub use macos::{bundle_executable_path, LoadedModule};
#[cfg(target_os = "windows")]
pub use windows::LoadedModule;
