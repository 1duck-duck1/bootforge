//! J-Link / 探针内存读取：
//! 通过已连接的 probe-rs 会话读取 Flash / RAM 任意区间，可仅预览或落盘为 .bin，
//! 返回 SHA-256、耗时与首 4 KB 预览。读取期间持有会话锁，避免与烧录/RTT 并发。
use crate::state::AppState;
use parking_lot::Mutex;
use probe_rs::{MemoryInterface, Session};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};

/// 单次读取上限，避免一次分配过大内存。
const MAX_READ_LEN: u64 = 16 * 1024 * 1024;
const READ_CHUNK: usize = 64 * 1024;
const PREVIEW_LEN: usize = 4 * 1024;

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryReadOptions {
    pub address: u64,
    pub length: u64,
    /// 为空时只读取并返回预览/哈希，不落盘。
    #[serde(default)]
    pub output_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryReadResult {
    pub address: u64,
    pub length: u64,
    pub output_path: Option<String>,
    pub sha256: String,
    pub preview_hex: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
struct ReadProgress {
    read: u64,
    total: u64,
}

#[tauri::command]
pub async fn read_memory(
    options: MemoryReadOptions,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<MemoryReadResult, String> {
    validate_options(&options)?;
    let session_slot = Arc::clone(&state.session);
    tauri::async_runtime::spawn_blocking(move || read_memory_blocking(&session_slot, options, app))
        .await
        .map_err(|e| format!("内存读取任务异常: {e}"))?
}

fn validate_options(options: &MemoryReadOptions) -> Result<(), String> {
    if options.length == 0 {
        return Err("读取长度必须大于 0".into());
    }
    if options.length > MAX_READ_LEN {
        return Err(format!(
            "单次最多读取 {} MB，请分段读取",
            MAX_READ_LEN / 1024 / 1024
        ));
    }
    options
        .address
        .checked_add(options.length)
        .ok_or_else(|| "地址范围溢出".to_string())?;
    Ok(())
}

fn read_memory_blocking(
    session_slot: &Arc<Mutex<Option<Session>>>,
    options: MemoryReadOptions,
    app: AppHandle,
) -> Result<MemoryReadResult, String> {
    let started = Instant::now();
    let mut guard = session_slot
        .try_lock()
        .ok_or_else(|| "探针正忙（烧录/RTT 进行中），请稍后再试".to_string())?;
    let session = guard
        .as_mut()
        .ok_or_else(|| "尚未连接探针，请先连接".to_string())?;
    let mut core = session.core(0).map_err(|e| format!("访问内核失败: {e}"))?;

    let total = options.length as usize;
    let mut data = vec![0u8; total];
    let mut chunk = vec![0u8; READ_CHUNK.min(total)];
    let mut done = 0usize;
    while done < total {
        let n = (total - done).min(chunk.len());
        let address = options.address + done as u64;
        core.read(address, &mut chunk[..n])
            .map_err(|e| format!("读取失败 @0x{address:08X}: {e}"))?;
        data[done..done + n].copy_from_slice(&chunk[..n]);
        done += n;
        let _ = app.emit(
            "jlink-read-progress",
            ReadProgress {
                read: done as u64,
                total: options.length,
            },
        );
    }

    if let Some(path) = options.output_path.as_deref() {
        std::fs::write(path, &data).map_err(|e| format!("写入文件失败 {path}: {e}"))?;
    }

    let mut hasher = Sha256::new();
    hasher.update(&data);
    let sha256 = format!("{:x}", hasher.finalize());

    let preview = &data[..data.len().min(PREVIEW_LEN)];
    let mut preview_hex = String::with_capacity(preview.len() * 2);
    for &byte in preview {
        let _ = write!(preview_hex, "{byte:02X}");
    }

    Ok(MemoryReadResult {
        address: options.address,
        length: options.length,
        output_path: options.output_path,
        sha256,
        preview_hex,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_zero_and_oversized_ranges() {
        let zero = MemoryReadOptions {
            address: 0x0800_0000,
            length: 0,
            output_path: None,
        };
        assert!(validate_options(&zero).is_err());

        let oversized = MemoryReadOptions {
            address: 0x0800_0000,
            length: MAX_READ_LEN + 1,
            output_path: None,
        };
        assert!(validate_options(&oversized).is_err());
    }

    #[test]
    fn rejects_address_overflow() {
        let options = MemoryReadOptions {
            address: u64::MAX - 1,
            length: 4,
            output_path: None,
        };
        assert!(validate_options(&options).is_err());
    }
}
