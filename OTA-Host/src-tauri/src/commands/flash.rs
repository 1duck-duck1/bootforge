//! probe-rs 原生烧录（参考 OmniProbe 架构）：
//! 复用已连接的探针会话，只写签名镜像的有效数据段（镜像头 + 镜像体 + TLV），
//! 槽烧录时在槽尾生成 MCUboot trailer；段级预校验跳过已一致内容，
//! 结构化进度通过 "flash-progress" 事件推给前端。
use crate::commands::image::{BOOT_MAGIC, IMAGE_MAGIC, TRAILER_SIZE};
use crate::serial::ota::image_payload_len;
use crate::state::AppState;
use parking_lot::Mutex;
use probe_rs::flashing::{DownloadOptions, FlashProgress, ProgressEvent, ProgressOperation};
use probe_rs::{MemoryInterface, Session};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

/// 进度跟踪状态（擦除 0-30%、编程 30-90%、收尾 90-100%）
#[derive(Debug)]
struct ProgressState {
    erase_total: u64,
    erase_current: u64,
    program_total: u64,
    program_current: u64,
}

impl ProgressState {
    fn new() -> Self {
        Self {
            erase_total: 0,
            erase_current: 0,
            program_total: 0,
            program_current: 0,
        }
    }

    fn calculate_progress(&self) -> f32 {
        if self.program_total > 0 {
            // 编程阶段: 30% - 90%
            0.30 + (self.program_current as f32 / self.program_total as f32) * 0.60
        } else if self.erase_total > 0 {
            // 擦除阶段: 0% - 30%
            (self.erase_current as f32 / self.erase_total as f32) * 0.30
        } else {
            0.0
        }
    }
}

/// 烧录参数。地址由前端按槽位计算（Primary 0x08020000 / Secondary 0x08080000）。
#[derive(Debug, Clone, Deserialize)]
pub struct FlashOptions {
    pub bin_path: String,
    /// 烧录目标地址（BIN 基地址）
    pub address: u64,
    /// 烧录后校验
    #[serde(default = "default_true")]
    pub verify: bool,
    /// 烧录后复位芯片
    #[serde(default = "default_true")]
    pub reset_after: bool,
    /// 目标为镜像槽时传入槽大小：只写有效镜像，并在槽尾生成 trailer。
    /// 自定义地址（如 Bootloader）留空，按文件原样写入。
    #[serde(default)]
    pub slot_size: Option<u64>,
    /// 是否强制要求文件为 MCUboot 签名镜像（默认开启）。
    /// 关闭后按原始 BIN 原样写入，不裁剪、不生成 trailer。
    #[serde(default = "default_true")]
    pub require_mcuboot: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct FlashProgressEvent {
    pub phase: String,
    pub progress: f32,
    pub message: String,
}

fn emit_progress(app: &AppHandle, phase: &str, progress: f32, message: String) {
    let _ = app.emit(
        "flash-progress",
        FlashProgressEvent {
            phase: phase.to_string(),
            progress,
            message,
        },
    );
}

#[tauri::command]
pub async fn flash_firmware(
    options: FlashOptions,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<(), String> {
    // 烧录可能持续数十秒，整段放到阻塞线程执行
    let session_slot = Arc::clone(&state.session);
    tauri::async_runtime::spawn_blocking(move || {
        // 烧录期间持有 session 锁；未连接直接报错
        let mut guard = session_slot.lock();
        let session = guard.as_mut().ok_or("尚未连接探针，请先连接")?;
        flash_firmware_blocking(session, options, app)
    })
    .await
    .map_err(|e| format!("烧录任务异常: {e}"))?
}

fn flash_firmware_blocking(
    session: &mut Session,
    options: FlashOptions,
    app: AppHandle,
) -> Result<(), String> {
    let path = Path::new(&options.bin_path);
    if !path.exists() {
        return Err(format!("文件不存在: {}", options.bin_path));
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase)
        .as_deref()
    {
        Some("bin") => {}
        other => {
            return Err(format!(
                "仅支持 BIN 格式（签名产物），当前扩展名: {other:?}"
            ))
        }
    }

    let data = std::fs::read(path).map_err(|e| format!("读取固件失败: {e}"))?;
    if data.is_empty() {
        return Err("固件文件为空".into());
    }
    let base = options.address;

    // MCUboot 校验开启时：槽烧录会裁剪填充并在槽尾生成 trailer；
    // 关闭时：无论目标地址，均按原始 BIN 原样写入。
    let (image_len, slot_size) = if options.require_mcuboot {
        if data.len() < 4 || u32::from_le_bytes([data[0], data[1], data[2], data[3]]) != IMAGE_MAGIC
        {
            return Err("已开启 MCUboot 校验，但文件不是有效的 MCUboot 签名镜像".into());
        }
        let Some(len) = image_payload_len(&data) else {
            return Err("无法解析镜像头/TLV，签名产物可能已损坏".into());
        };
        match options.slot_size {
            Some(slot_size) => {
                if len as u64 + TRAILER_SIZE as u64 > slot_size {
                    return Err(format!(
                        "镜像 {} 字节超过槽容量 {} 字节（需为 trailer 预留 {} 字节）",
                        len, slot_size, TRAILER_SIZE
                    ));
                }
                (len, Some(slot_size))
            }
            // 自定义地址：校验通过后仍按完整文件写入，避免丢掉尾部填充/TLV。
            None => (data.len(), None),
        }
    } else {
        if let Some(slot_size) = options.slot_size {
            if data.len() as u64 > slot_size {
                return Err(format!(
                    "文件 {} 字节超过槽容量 {} 字节",
                    data.len(),
                    slot_size
                ));
            }
        }
        (data.len(), None)
    };

    let image = &data[..image_len];
    let trailer = slot_size.map(|size| {
        // MCUboot trailer：swap_info/copy_done/image_ok 保持 0xFF，槽尾写 magic，
        // 等价于 imgtool --pad 生成的"未确认槽"初始状态。
        let mut buf = [0xFFu8; TRAILER_SIZE];
        buf[24..40].copy_from_slice(&BOOT_MAGIC);
        (base + size - TRAILER_SIZE as u64, buf)
    });

    let total = image.len() as u64
        + if trailer.is_some() {
            TRAILER_SIZE as u64
        } else {
            0
        };
    let mut regions: Vec<(u64, &[u8])> = vec![(base, image)];
    if let Some((addr, buf)) = trailer.as_ref() {
        regions.push((*addr, &buf[..]));
    }

    emit_progress(
        &app,
        "info",
        0.0,
        format!(
            "{}，写入 {} 字节{}{}",
            if options.require_mcuboot {
                "MCUboot 校验通过"
            } else {
                "MCUboot 校验已关闭（原始 BIN）"
            },
            image.len(),
            if trailer.is_some() {
                "，槽尾生成 trailer"
            } else {
                ""
            },
            if data.len() > image_len {
                format!(
                    "（文件尾部 {} 字节填充/旧 trailer 跳过）",
                    data.len() - image_len
                )
            } else {
                String::new()
            }
        ),
    );

    // 预校验：逐段读回比较，已一致的段跳过（probe-rs 0.32 的 preverify 未实现，自行实现段级比较）
    let mut loader = session.target().flash_loader();
    let mut all_identical = true;
    let mut verified_bytes = 0u64;
    for (addr, bytes) in regions {
        let mut current = vec![0u8; bytes.len()];
        {
            let mut core = session.core(0).map_err(|e| format!("访问内核失败: {e}"))?;
            core.read(addr, &mut current)
                .map_err(|e| format!("预校验读取失败 @0x{:08X}: {e}", addr))?;
        }
        verified_bytes += bytes.len() as u64;
        emit_progress(
            &app,
            "preverify",
            0.0,
            format!("预校验 {}/{} 字节", verified_bytes, total),
        );
        if current == bytes {
            continue;
        }
        all_identical = false;
        loader
            .add_data(addr, bytes)
            .map_err(|e| format!("准备烧录数据失败: {e}"))?;
    }

    if all_identical {
        emit_progress(&app, "complete", 1.0, "内容已一致，无需烧录".to_string());
        return Ok(());
    }

    // 进度回调 → "flash-progress" 事件
    let progress_state = Arc::new(Mutex::new(ProgressState::new()));
    let app_clone = app.clone();
    let progress_state_clone = Arc::clone(&progress_state);

    let progress_callback = FlashProgress::new(move |event| {
        let mut state = progress_state_clone.lock();

        let (phase, message) = match event {
            ProgressEvent::FlashLayoutReady { .. } => {
                ("init".to_string(), "Flash 布局准备完成".to_string())
            }
            ProgressEvent::AddProgressBar { operation, total } => match operation {
                ProgressOperation::Erase => {
                    state.erase_total = total.unwrap_or(0);
                    (
                        "init".to_string(),
                        format!("准备擦除 {} 字节", state.erase_total),
                    )
                }
                ProgressOperation::Program => {
                    state.program_total = total.unwrap_or(0);
                    (
                        "init".to_string(),
                        format!("准备编程 {} 字节", state.program_total),
                    )
                }
                ProgressOperation::Fill => ("init".to_string(), "准备填充数据".to_string()),
                ProgressOperation::Verify => ("init".to_string(), "准备校验".to_string()),
            },
            ProgressEvent::Started(operation) => match operation {
                ProgressOperation::Fill => ("fill".to_string(), "开始填充数据".to_string()),
                ProgressOperation::Erase => {
                    state.erase_current = 0;
                    ("erase".to_string(), "开始擦除".to_string())
                }
                ProgressOperation::Program => {
                    state.program_current = 0;
                    ("program".to_string(), "开始编程".to_string())
                }
                ProgressOperation::Verify => ("verify".to_string(), "开始校验".to_string()),
            },
            ProgressEvent::Progress {
                operation, size, ..
            } => match operation {
                ProgressOperation::Fill => ("fill".to_string(), format!("已填充 {} 字节", size)),
                ProgressOperation::Erase => {
                    state.erase_current += size;
                    state.erase_total = state.erase_current.max(state.erase_total);
                    (
                        "erase".to_string(),
                        format!("已擦除 {} 字节", state.erase_current),
                    )
                }
                ProgressOperation::Program => {
                    state.program_current += size;
                    (
                        "program".to_string(),
                        format!(
                            "已编程 {}/{} 字节",
                            state.program_current, state.program_total
                        ),
                    )
                }
                ProgressOperation::Verify => {
                    ("verify".to_string(), format!("已校验 {} 字节", size))
                }
            },
            ProgressEvent::Failed(operation) => match operation {
                ProgressOperation::Fill => ("fill".to_string(), "填充失败".to_string()),
                ProgressOperation::Erase => ("erase".to_string(), "擦除失败".to_string()),
                ProgressOperation::Program => ("program".to_string(), "编程失败".to_string()),
                ProgressOperation::Verify => ("verify".to_string(), "校验失败".to_string()),
            },
            ProgressEvent::Finished(operation) => match operation {
                ProgressOperation::Fill => ("fill".to_string(), "填充完成".to_string()),
                ProgressOperation::Erase => ("erase".to_string(), "擦除完成".to_string()),
                ProgressOperation::Program => ("program".to_string(), "编程完成".to_string()),
                ProgressOperation::Verify => ("verify".to_string(), "校验完成".to_string()),
            },
            ProgressEvent::DiagnosticMessage { message } => ("info".to_string(), message),
        };

        let progress = state.calculate_progress();
        let _ = app_clone.emit(
            "flash-progress",
            FlashProgressEvent {
                phase,
                progress,
                message,
            },
        );
    });

    let mut download_options = DownloadOptions::default();
    // 扇区擦除：只擦数据段覆盖的扇区，绝不整片擦除（保护 BOOT 与其他槽）
    download_options.do_chip_erase = false;
    download_options.verify = options.verify;
    download_options.progress = progress_callback;

    loader
        .commit(session, download_options)
        .map_err(|e| format!("烧录失败: {e:#}"))?;

    emit_progress(&app, "finishing", 0.95, "烧录完成，正在收尾...".to_string());

    // 烧录完成复位芯片（MCUboot 从 BOOT 重新启动，检测新固件）
    if options.reset_after {
        emit_progress(&app, "reset", 0.98, "正在复位芯片...".to_string());
        let mut core = session.core(0).map_err(|e| format!("访问内核失败: {e}"))?;
        core.reset().map_err(|e| format!("复位失败: {e}"))?;
    }

    emit_progress(&app, "complete", 1.0, "烧录完成".to_string());

    Ok(())
}
