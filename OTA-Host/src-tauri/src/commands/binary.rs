//! 二进制工作台后端：分页读取、补丁保存、十六进制搜索。
//!
//! 前端按 8 KB 分页读取，编辑只回传"偏移 + 替换字节"的补丁列表。保存时
//! 流式复制原文件并在临时文件上应用补丁，最后原子替换目标，避免大文件
//! 通过 JSON IPC 整份往返，也避免写坏原文件。

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// 单次读取上限（对应前端一个分页）。
const MAX_READ_LEN: u32 = 1024 * 1024;
/// 允许打开的最大文件尺寸。
const MAX_FILE_SIZE: u64 = 256 * 1024 * 1024;
/// 单次搜索最多返回的命中数。
const MAX_SEARCH_RESULTS: u32 = 500;
const IO_CHUNK: usize = 64 * 1024;

/// MCUboot 槽位 trailer：swap_info(8) + copy_done(8) + image_ok(8) + magic(16)。
const BOOT_TRAILER_SIZE: u64 = 40;
/// trailer 末尾的 16 字节 magic（BOOT_MAX_ALIGN = 8）。
const BOOT_MAGIC: [u8; 16] = [
    0x77, 0xc2, 0x95, 0xf3, 0x60, 0xd2, 0xef, 0x7f, 0x35, 0x52, 0x50, 0x0f, 0x2c, 0xb6, 0x79, 0x80,
];

#[derive(Debug, Clone, Serialize)]
pub struct BinaryInfo {
    pub path: String,
    pub size: u64,
    pub sha256: String,
    pub crc32: u32,
    /// 文件末尾检测到 MCUboot trailer magic 时的 trailer 起始偏移。
    pub trailer_offset: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BytePatch {
    pub offset: u64,
    /// base64 编码的替换字节；只允许覆盖，不允许改变文件长度。
    pub data: String,
}

fn ioe(err: io::Error) -> String {
    format!("文件操作失败: {err}")
}

/// Windows 的 canonicalize 会带 `\\?\` 前缀，展示与回传时去掉。
fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    text
}

fn validate_file(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("文件路径为空".to_string());
    }
    let canonical =
        fs::canonicalize(trimmed).map_err(|e| format!("无法打开文件 {trimmed}: {e}"))?;
    let meta = fs::metadata(&canonical).map_err(ioe)?;
    if !meta.is_file() {
        return Err(format!("{} 不是普通文件", display_path(&canonical)));
    }
    if meta.len() > MAX_FILE_SIZE {
        return Err(format!(
            "文件过大（{} 字节），上限 {} 字节",
            meta.len(),
            MAX_FILE_SIZE
        ));
    }
    Ok(canonical)
}

fn crc32_table() -> &'static [u32; 256] {
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut table = [0u32; 256];
        for (i, slot) in table.iter_mut().enumerate() {
            let mut crc = i as u32;
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xEDB8_8320
                } else {
                    crc >> 1
                };
            }
            *slot = crc;
        }
        table
    })
}

fn crc32_update(crc: u32, data: &[u8]) -> u32 {
    let table = crc32_table();
    let mut value = crc;
    for &byte in data {
        value = table[((value ^ u32::from(byte)) & 0xFF) as usize] ^ (value >> 8);
    }
    value
}

fn decode_hex(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ',' && *c != '-' && *c != '_')
        .collect();
    let cleaned = cleaned
        .strip_prefix("0x")
        .or_else(|| cleaned.strip_prefix("0X"))
        .unwrap_or(&cleaned);
    if cleaned.is_empty() {
        return Err("搜索内容为空".to_string());
    }
    if cleaned.len() % 2 != 0 {
        return Err("HEX 字符数量必须为偶数".to_string());
    }

    let bytes = cleaned.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0]).ok_or_else(|| format!("非法 HEX 字符: {}", pair[0] as char))?;
        let lo = hex_nibble(pair[1]).ok_or_else(|| format!("非法 HEX 字符: {}", pair[1] as char))?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn copy_exact(src: &mut File, dst: &mut File, len: u64) -> Result<(), String> {
    if len == 0 {
        return Ok(());
    }
    let copied = io::copy(&mut (&mut *src).take(len), dst).map_err(ioe)?;
    if copied != len {
        return Err("源文件在复制期间被截断".to_string());
    }
    Ok(())
}

/// 把临时文件安装到目标位置：优先 rename，跨卷时退化为复制。
fn install_temp(tmp: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        if target.exists() {
            fs::remove_file(target).map_err(|e| format!("替换目标文件失败: {e}"))?;
        }
    }
    match fs::rename(tmp, target) {
        Ok(()) => Ok(()),
        Err(_) => {
            fs::copy(tmp, target).map_err(|e| format!("写入目标文件失败: {e}"))?;
            fs::remove_file(tmp).map_err(ioe)?;
            Ok(())
        }
    }
}

fn save_binary_sync(
    path: &str,
    patches: &[BytePatch],
    output: &str,
    create_backup: bool,
) -> Result<(), String> {
    let src = validate_file(path)?;
    let size = fs::metadata(&src).map_err(ioe)?.len();
    let out = if output.trim().is_empty() {
        src.clone()
    } else {
        PathBuf::from(output.trim())
    };

    if let Some(parent) = out.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("创建输出目录失败: {e}"))?;
        }
    }
    if out.exists() {
        let meta = fs::metadata(&out).map_err(ioe)?;
        if !meta.is_file() {
            return Err(format!("{} 不是普通文件", display_path(&out)));
        }
        if create_backup {
            let backup = PathBuf::from(format!("{}.bak", display_path(&out)));
            fs::copy(&out, &backup).map_err(|e| format!("创建备份失败: {e}"))?;
        }
    }

    let mut decoded: Vec<(u64, Vec<u8>)> = Vec::with_capacity(patches.len());
    for patch in patches {
        let data = BASE64
            .decode(patch.data.as_bytes())
            .map_err(|e| format!("补丁 base64 解码失败: {e}"))?;
        if data.is_empty() {
            continue;
        }
        if patch.offset > size || data.len() as u64 > size - patch.offset {
            return Err(format!(
                "补丁越界: offset={} len={}",
                patch.offset,
                data.len()
            ));
        }
        decoded.push((patch.offset, data));
    }
    decoded.sort_by_key(|(offset, _)| *offset);
    for pair in decoded.windows(2) {
        let prev_end = pair[0].0 + pair[0].1.len() as u64;
        if prev_end > pair[1].0 {
            return Err("补丁区间重叠".to_string());
        }
    }

    let file_name = out
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("binary");
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = out.with_file_name(format!(
        ".{file_name}.tmp-{}-{stamp}",
        std::process::id()
    ));

    let result = (|| -> Result<(), String> {
        let mut src_file = File::open(&src).map_err(ioe)?;
        let mut dst = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(ioe)?;

        let mut cursor = 0u64;
        for (offset, data) in &decoded {
            copy_exact(&mut src_file, &mut dst, *offset - cursor)?;
            dst.write_all(data).map_err(ioe)?;
            cursor = *offset + data.len() as u64;
            // 补丁覆盖的源字节同样要跳过，保证源/目标游标同步
            src_file.seek(SeekFrom::Start(cursor)).map_err(ioe)?;
        }
        copy_exact(&mut src_file, &mut dst, size - cursor)?;
        dst.sync_all().map_err(ioe)?;
        drop(dst);

        install_temp(&tmp, &out)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn search_stream(
    file: &mut File,
    from: u64,
    pattern: &[u8],
    limit: usize,
) -> io::Result<Vec<u64>> {
    let mut results = Vec::new();
    let mut carry: Vec<u8> = Vec::new();
    let mut carry_start = from;
    let mut last_match: Option<u64> = None;
    let mut buf = vec![0u8; IO_CHUNK];

    while results.len() < limit {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }

        let mut chunk = Vec::with_capacity(carry.len() + read);
        chunk.extend_from_slice(&carry);
        chunk.extend_from_slice(&buf[..read]);

        let mut search_from = 0usize;
        while let Some(pos) = find_subslice(&chunk[search_from..], pattern) {
            let absolute = carry_start + (search_from + pos) as u64;
            if last_match.is_none_or(|previous| absolute > previous) {
                results.push(absolute);
                last_match = Some(absolute);
                if results.len() >= limit {
                    break;
                }
            }
            search_from += pos + 1;
        }

        let keep = pattern.len().saturating_sub(1).min(chunk.len());
        carry_start += (chunk.len() - keep) as u64;
        carry = chunk[chunk.len() - keep..].to_vec();
    }

    Ok(results)
}

#[tauri::command]
pub async fn open_binary(path: String) -> Result<BinaryInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = validate_file(&path)?;
        let mut file = File::open(&canonical).map_err(ioe)?;
        let size = file.metadata().map_err(ioe)?.len();

        let mut hasher = Sha256::new();
        let mut crc = 0xFFFF_FFFFu32;
        let mut buf = vec![0u8; IO_CHUNK];
        loop {
            let read = file.read(&mut buf).map_err(ioe)?;
            if read == 0 {
                break;
            }
            hasher.update(&buf[..read]);
            crc = crc32_update(crc, &buf[..read]);
        }
        let sha256 = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let crc32 = crc ^ 0xFFFF_FFFF;

        let trailer_offset = if size >= BOOT_TRAILER_SIZE {
            let mut tail = [0u8; 16];
            file.seek(SeekFrom::Start(size - 16)).map_err(ioe)?;
            if file.read_exact(&mut tail).is_ok() && tail == BOOT_MAGIC {
                Some(size - BOOT_TRAILER_SIZE)
            } else {
                None
            }
        } else {
            None
        };

        Ok(BinaryInfo {
            path: display_path(&canonical),
            size,
            sha256,
            crc32,
            trailer_offset,
        })
    })
    .await
    .map_err(|e| format!("读取文件任务异常: {e}"))?
}

#[tauri::command]
pub async fn read_binary_range(path: String, offset: u64, len: u32) -> Result<String, String> {
    if len == 0 || len > MAX_READ_LEN {
        return Err(format!("读取长度必须在 1..={MAX_READ_LEN} 之间"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = validate_file(&path)?;
        let mut file = File::open(&canonical).map_err(ioe)?;
        let size = file.metadata().map_err(ioe)?.len();
        if offset >= size {
            return Ok(String::new());
        }
        let count = (size - offset).min(u64::from(len)) as usize;
        let mut buf = vec![0u8; count];
        file.seek(SeekFrom::Start(offset)).map_err(ioe)?;
        file.read_exact(&mut buf).map_err(ioe)?;
        Ok(BASE64.encode(buf))
    })
    .await
    .map_err(|e| format!("读取文件任务异常: {e}"))?
}

#[tauri::command]
pub async fn save_binary(
    path: String,
    patches: Vec<BytePatch>,
    output: String,
    create_backup: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_binary_sync(&path, &patches, &output, create_backup)
    })
    .await
    .map_err(|e| format!("保存任务异常: {e}"))?
}

#[tauri::command]
pub async fn search_binary(
    path: String,
    pattern_hex: String,
    from: u64,
    limit: u32,
) -> Result<Vec<u64>, String> {
    let pattern = decode_hex(&pattern_hex)?;
    let limit = limit.clamp(1, MAX_SEARCH_RESULTS) as usize;
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = validate_file(&path)?;
        let mut file = File::open(&canonical).map_err(ioe)?;
        let size = file.metadata().map_err(ioe)?.len();
        if from >= size {
            return Ok(Vec::new());
        }
        file.seek(SeekFrom::Start(from)).map_err(ioe)?;
        search_stream(&mut file, from, &pattern, limit).map_err(ioe)
    })
    .await
    .map_err(|e| format!("搜索任务异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_matches_ieee_reference() {
        let crc = crc32_update(0xFFFF_FFFF, b"123456789") ^ 0xFFFF_FFFF;
        assert_eq!(crc, 0xCBF4_3926);
    }

    #[test]
    fn hex_decoder_accepts_common_separators() {
        assert_eq!(
            decode_hex("0xDE AD be-ef").unwrap(),
            vec![0xDE, 0xAD, 0xBE, 0xEF]
        );
        assert!(decode_hex("ABC").is_err());
        assert!(decode_hex("").is_err());
    }

    #[test]
    fn find_subslice_reports_offsets() {
        let hay = b"baba";
        assert_eq!(find_subslice(hay, b"aba"), Some(1));
        assert_eq!(find_subslice(hay, b"zz"), None);
    }

    #[test]
    fn save_applies_patches_and_creates_backup() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "ota-binary-test-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.bin");
        fs::write(&file, [0u8, 1, 2, 3, 4, 5, 6, 7]).unwrap();
        let path = file.to_str().unwrap();

        let patches = vec![
            BytePatch {
                offset: 1,
                data: BASE64.encode([0xAA, 0xBB]),
            },
            BytePatch {
                offset: 6,
                data: BASE64.encode([0xCC]),
            },
        ];
        save_binary_sync(path, &patches, path, true).unwrap();
        assert_eq!(
            fs::read(&file).unwrap(),
            vec![0, 0xAA, 0xBB, 3, 4, 5, 0xCC, 7]
        );
        assert_eq!(
            fs::read(dir.join("a.bin.bak")).unwrap(),
            vec![0, 1, 2, 3, 4, 5, 6, 7]
        );

        let out_of_bounds = vec![BytePatch {
            offset: 7,
            data: BASE64.encode([0u8, 0u8]),
        }];
        assert!(save_binary_sync(path, &out_of_bounds, path, false).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
