//! A crash can leave a dead process behind (Windows' crash snapshot: no threads, no handles)
//! that still has the database's `-shm` mapped. SQLite then cannot truncate it, and every open
//! fails with "disk I/O error" until a reboot. Renaming the file frees the name; SQLite builds a
//! new one from the `-wal`. A live connection opens `-shm` without delete sharing, so the rename
//! fails there and nothing is taken from it.

use rusqlite::{ffi, Connection, Error};
use std::path::Path;

pub(super) fn set_aside(path: &Path) -> bool {
    let mut shm = path.as_os_str().to_owned();
    shm.push("-shm");
    let shm = Path::new(&shm);
    if !shm.exists() {
        return false;
    }
    let probe = Connection::open(path).and_then(|db| db.query_row("PRAGMA schema_version", [], |_| Ok(())));
    let Err(Error::SqliteFailure(error, _)) = probe else { return false };
    if ![ffi::SQLITE_IOERR_TRUNCATE, ffi::SQLITE_IOERR_SHMOPEN, ffi::SQLITE_IOERR_SHMSIZE].contains(&error.extended_code) {
        return false;
    }
    let mut aside = shm.as_os_str().to_owned();
    aside.push(format!(".stuck-{}", super::now()));
    match std::fs::rename(shm, &aside) {
        Ok(()) => {
            eprintln!("PandaCode: set aside a database -shm file a dead process still mapped.");
            true
        }
        Err(error) => {
            eprintln!("PandaCode: could not set aside the database -shm file: {error}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::storage::Store;
    use std::os::windows::io::{AsRawHandle, RawHandle};

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileMappingW(file: RawHandle, attributes: *const u8, protect: u32, high: u32, low: u32, name: *const u16) -> RawHandle;
        fn CloseHandle(handle: RawHandle) -> i32;
    }
    const PAGE_READWRITE: u32 = 4;

    #[test]
    fn a_shm_left_mapped_by_a_dead_process_does_not_keep_the_database_shut() {
        let dir = std::env::temp_dir().join(format!("pandacode-stuck-shm-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kingcode.sqlite3");
        drop(Store::open(&path).unwrap());
        let shm = dir.join("kingcode.sqlite3-shm");
        std::fs::write(&shm, [0u8; 32768]).unwrap();
        let file = std::fs::OpenOptions::new().read(true).write(true).open(&shm).unwrap();
        // What the dead process keeps: the section, with no handle to the file.
        let mapping = unsafe { CreateFileMappingW(file.as_raw_handle(), std::ptr::null(), PAGE_READWRITE, 0, 0, std::ptr::null()) };
        assert!(!mapping.is_null());
        drop(file);

        let opened = Store::open(&path).map(drop);

        unsafe { CloseHandle(mapping) };
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(opened, Ok(()));
    }
}
