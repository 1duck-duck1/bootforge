//! J-Link / 探针内存读取：
//! 通过已连接的 probe-rs 会话读取 Flash / RAM 任意区间并落盘为 .bin，
//! 返回 SHA-256、耗时与文件路径；未指定输出路径时写到临时文件，供
//! 上位机按二进制查看的方式分页显示。读取期间持有会话锁，避免与烧录/RTT 并发。
use crate::state::AppState;
use parking_lot::Mutex;
use probe_rs::{MemoryInterface, Session};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};

/// 单次读取上限，避免一次分配过大内存。
const MAX_READ_LEN: u64 = 16 * 1024 * 1024;
const READ_CHUNK: usize = 64 * 1024;

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryReadOptions {
    pub address: u64,
    pub length: u64,
    /// 为空时写入系统临时文件，仅用于上位机十六进制查看。
    #[serde(default)]
    pub output_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryReadResult {
    pub address: u64,
    pub length: u64,
    /// 实际落盘路径：用户选择的保存路径，或读取用的临时文件。
    pub output_path: Option<String>,
    pub sha256: String,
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

    let output_path = match options.output_path.as_deref() {
        Some(path) => {
            std::fs::write(path, &data).map_err(|e| format!("写入文件失败 {path}: {e}"))?;
            path.to_string()
        }
        None => {
            // 固定临时文件名：上位机读取期间旧视图已卸载，重新读取会覆盖。
            let path = std::env::temp_dir().join("ota-host-jlink-read.bin");
            std::fs::write(&path, &data)
                .map_err(|e| format!("写入临时文件失败 {}: {e}", path.display()))?;
            path.to_string_lossy().into_owned()
        }
    };

    let mut hasher = Sha256::new();
    hasher.update(&data);
    let sha256 = format!("{:x}", hasher.finalize());

    Ok(MemoryReadResult {
        address: options.address,
        length: options.length,
        output_path: Some(output_path),
        sha256,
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
