pub mod commands;
#[cfg(windows)]
mod jlink;
pub mod serial;
pub mod state;

use state::AppState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(AppState::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // 串口命令
            commands::serial::list_serial_ports_cmd,
            commands::serial::connect_serial,
            commands::serial::disconnect_serial,
            commands::serial::write_serial,
            commands::serial::write_serial_string,
            commands::serial::start_serial,
            commands::serial::stop_serial,
            // 串口 OTA 命令
            commands::serial_ota::serial_ota_flash,
            commands::serial_ota::serial_ota_abort,
            commands::serial_ota::serial_ota_device_info,
            // OTA 签名命令
            commands::ota::sign_firmware,
            // 探针连接命令
            commands::probe::list_probes,
            commands::probe::search_chips,
            commands::probe::get_chip_info,
            commands::probe::connect_target,
            commands::probe::disconnect,
            commands::probe::get_connection_status,
            // probe-rs 烧录命令
            commands::flash::flash_firmware,
            // J-Link / 探针内存读取
            commands::jlink::read_memory,
            // RTT 命令
            commands::rtt::start_rtt,
            commands::rtt::stop_rtt,
            commands::rtt::write_rtt,
            // 镜像校验 / 槽位状态 / 文本导出
            commands::image::inspect_image,
            commands::image::read_slot_status,
            commands::fs::save_text_file,
            // 二进制工作台
            commands::binary::open_binary,
            commands::binary::read_binary_range,
            commands::binary::save_binary,
            commands::binary::search_binary,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
