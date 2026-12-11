// Manokshmi CarCare - Tauri desktop shell.
//
// Same architecture as Manokshmi RestroBill / BarBill: the HTML/JS app runs in a native
// Windows shell with a real SQLite database (tauri-plugin-sql owns the
// connection + migration history). Every schema change from now on is a NEW
// file in src-tauri/migrations/, never an edit to an old one.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri_plugin_sql::{Migration, MigrationKind};

fn migrations() -> Vec<Migration> {
    vec![Migration {
        version: 1,
        description: "init_records_table",
        sql: include_str!("../migrations/0001_init.sql"),
        kind: MigrationKind::Up,
    }]
    // Next schema change: append Migration { version: 2, ... }. Never edit version 1.
}

/// Windows MachineGuid -- stable per Windows install; used as the licence device id.
#[tauri::command]
fn get_device_fingerprint() -> Result<String, String> {
    machine_uid::get().map_err(|e| format!("could not read machine id: {e}"))
}

/// Opens a link (WhatsApp / mailto) in the user's default handler. The WebView
/// blocks window.open(), so the app calls this instead. Only http(s), mailto and whatsapp://send
/// are allowed so a crafted string can never launch a program.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_lowercase();
    if !(lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:")
        || lower.starts_with("whatsapp://send?"))
    {
        return Err("blocked: only http, https, mailto and whatsapp links can be opened".into());
    }
    if url.len() > 8000 || url.contains('\0') || url.contains('\n') || url.contains('\r') {
        return Err("blocked: invalid link".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn()
            .map_err(|e| format!("could not open link: {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("open_external is only implemented for Windows".into())
    }
}

/// True when the WhatsApp desktop app looks installed (classic install, or the Microsoft Store app).
/// Only reads the registry / checks a folder; never starts anything. The app falls back to
/// WhatsApp Web when this says false, and the owner can force either way in Settings.
#[tauri::command]
fn whatsapp_installed() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let reg_ok = |args: &[&str]| -> bool {
            std::process::Command::new("reg")
                .args(args)
                .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        };
        if reg_ok(&["query", "HKCR\\whatsapp"]) {
            return true;
        }
        if reg_ok(&["query", "HKCU\\Software\\Classes\\whatsapp"]) {
            return true;
        }
        if reg_ok(&[
            "query",
            "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages",
            "/f",
            "5319275A.WhatsAppDesktop",
            "/k",
        ]) {
            return true;
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if std::path::Path::new(&local).join("WhatsApp").join("WhatsApp.exe").exists() {
                return true;
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Opens Windows Explorer with the given saved file selected (used by "Open folder" after an export).
#[tauri::command]
fn reveal_in_folder(path: String) -> Result<(), String> {
    if path.trim().is_empty() || path.len() > 500 || path.chars().any(|c| c.is_control()) {
        return Err("invalid path".into());
    }
    #[cfg(windows)]
    {
        if !std::path::Path::new(&path).exists() {
            return Err("that file no longer exists".into());
        }
        std::process::Command::new("explorer")
            .arg("/select,")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("could not open the folder: {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("opening a folder is only implemented for Windows".into())
    }
}

/// Last-resort exit used by the close routine's watchdog, so the app can never
/// get stuck open if a save/backup step hangs or a window permission is missing.
#[tauri::command]
fn force_exit(app: tauri::AppHandle) {
    app.exit(0);
    std::process::exit(0);
}

fn main() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:carcare.db", migrations())
                .build(),
        )
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![get_device_fingerprint, open_external, whatsapp_installed, force_exit, reveal_in_folder])
        .run(tauri::generate_context!())
        .expect("error while running Manokshmi CarCare");
}
