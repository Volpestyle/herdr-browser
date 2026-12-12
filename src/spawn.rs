//! Starting programs. The app has no console on Windows, so each console
//! program it starts (git, hc, curl) would open a window of its own.

use std::ffi::OsStr;
use std::process::Command;

pub fn command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Shells can open /dev/tty even with stdin redirected. Keep captured
/// commands from stopping the app's process group when it is a background job.
pub fn detached_command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = command(program);
    // No setsid on macOS: a pre_exec hook makes std fork, and a forked copy of
    // the app can hang before exec on a lock Chromium held in another thread.
    // It then lingers under the app's name and blocks updates. A new process
    // group still keeps terminal stop signals away from the app, and lets std
    // use posix_spawn.
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid is async-signal-safe and runs only in the new child.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    cmd
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::cell::Cell;

    thread_local! {
        static FORKED: Cell<bool> = const { Cell::new(false) };
    }
    extern "C" fn forked() {
        FORKED.with(|f| f.set(true));
    }

    #[test]
    fn detached_commands_get_their_own_process_group_without_forking() {
        // A fork runs this on the thread that forks; posix_spawn never does.
        unsafe { libc::pthread_atfork(Some(forked), None, None) };
        let out = super::detached_command("sh").args(["-c", "ps -o pgid= -p $$; echo $$"]).current_dir("/").output().unwrap();
        assert!(!FORKED.with(Cell::get));
        let text = String::from_utf8(out.stdout).unwrap();
        let mut ids = text.split_whitespace();
        let (pgid, pid) = (ids.next().unwrap(), ids.next().unwrap());
        assert_eq!(pgid, pid);
        assert_ne!(pgid, unsafe { libc::getpgrp() }.to_string());

        // The check above can fail: a pre_exec hook does fork.
        use std::os::unix::process::CommandExt;
        let mut hooked = super::command("true");
        unsafe { hooked.pre_exec(|| Ok(())) };
        hooked.status().unwrap();
        assert!(FORKED.with(Cell::get));
    }
}
