<div align="center">

# OTA-Boot

**STM32F407 上的掉电安全 A/B OTA：MCUboot 引导 + 示例应用 + 一体化上位机**

[![License](https://img.shields.io/badge/License-GPLv3-blue?style=flat-square)](LICENSE)
[![MCU](https://img.shields.io/badge/MCU-STM32F407VGT6-03234B?style=flat-square)]()
[![Bootloader](https://img.shields.io/badge/Bootloader-MCUboot-6f42c1?style=flat-square)]()
[![Signature](https://img.shields.io/badge/Signature-ECDSA%20P--256-2ea44f?style=flat-square)]()
[![Host](https://img.shields.io/badge/Host-Tauri%202%20%2B%20React-24C8DB?style=flat-square)]()
[![Protocol](https://img.shields.io/badge/Protocol-v3-f97316?style=flat-square)]()

</div>

<p align="center">
  <img src="docs/preview.png" alt="OTA-Host 主界面：设备信息、签名、串口 OTA 与槽位状态" width="880">
</p>

## ✨ 特性

- **掉电安全 A/B 升级**：MCUboot swap-scratch，test → 确认 → 自动回滚
- **签名与防回滚**：ECDSA P-256 + SHA-256 验签；镜像安全计数器 + OTP 单调计数，确认后才前移
- **版本防降级（可开关）**：上位机在擦除前比较镜像与设备主槽版本，可按需关闭
- **应用自确认**：自检通过并稳定运行 5 秒后调用 `boot_set_confirmed`
- **永不砖**：无可用镜像时进入永久串口恢复模式
- **一体化上位机**：串口升级、imgtool 签名、RTT 查看、探针烧写同一界面完成
- **布局自保护**：bootloader 区不进入 flash map，MCUboot 任何路径都擦不到自身

## 🧩 仓库结构

```
.
├─ Keil_OTA_Boot/   Bootloader：MCUboot 移植 + 串口 OTA（USART2，115200 8N1）
├─ Keil_App/        示例应用：自检确认、IWDG、串口/RTT 控制台
└─ OTA-Host/        上位机：Tauri 2 + React 18 + Rust（serialport / probe-rs）
```

## 🏗 架构

```mermaid
flowchart LR
    subgraph PC["上位机 OTA-Host"]
        UI["React 界面"]
        CORE["Rust 后端<br/>serialport · probe-rs · imgtool"]
    end
    subgraph DEV["STM32F407VGT6"]
        B["Bootloader<br/>MCUboot + 串口 OTA"]
        P[("Primary<br/>384 KB")]
        S[("Secondary<br/>384 KB")]
        X[("Scratch<br/>128 KB")]
        A["应用"]
    end
    UI --> CORE
    CORE -- "USART2 0x7E 帧" --> B
    CORE -- "SWD / JTAG" --> DEV
    B --> P
    B --> S
    B --> X
    B -- "boot_go 校验后跳转" --> A
```

## 🖼 界面预览

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/OTA.png" width="420" alt="OTA 升级"><br><sub>OTA 升级：设备信息、签名、串口 OTA 与槽位状态</sub></td>
    <td align="center" width="50%"><img src="docs/串口监视.png" width="420" alt="串口监视"><br><sub>串口监视：实时日志、发送与数据曲线</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/RTT.png" width="420" alt="RTT 调试"><br><sub>RTT 调试：SEGGER RTT 日志与实时图表</sub></td>
    <td align="center" width="50%"><img src="docs/固件烧录.png" width="420" alt="固件烧录"><br><sub>固件烧录：探针连接、擦写与校验</sub></td>
  </tr>
  <tr>
    <td align="center" colspan="2"><img src="docs/二进制查看.png" width="420" alt="二进制查看"><br><sub>二进制查看：分页浏览、十六进制搜索与补丁编辑</sub></td>
  </tr>
</table>

## 🚀 快速开始

**环境**：Keil MDK 5（STM32F4 DFP）、Python 3 + `imgtool`、Node 18+ / pnpm、Rust stable。

**1. Bootloader**：打开 `Keil_OTA_Boot/MDK-ARM/Keil_OTA_Boot.uvprojx` 编译，烧写到 `0x08000000`（扇区 0–4）。

**2. 应用**：打开 `Keil_App/MDK-ARM/Keil_App.uvprojx`，链接地址 `0x08020200`、大小 `0x5FE00`；可调试器直接烧写，也可经 OTA 下发。

**3. 生成密钥**（私钥勿入库）：

```bash
imgtool keygen -k root-ec-p256.pem -t ecdsa-p256
imgtool getpub -k root-ec-p256.pem     # 用输出数组替换 keys.c 中的 ecdsa_pub_key
```

**4. 签名**：

```bash
python -m imgtool sign \
  --key root-ec-p256.pem \
  --header-size 0x200 --pad-header --align 8 \
  --slot-size 0x60000 --version 1.0.1 \
  --security-counter 1 \
  Keil_App.bin Keil_App_signed.bin
```

**5. 上位机**：

```bash
cd OTA-Host
pnpm install
pnpm tauri dev      # 开发调试
pnpm tauri build    # 打包安装程序
```

升级流程：上位机发送 `OTA\n` → 应用写 RTC 备份寄存器并复位 → bootloader 打开 30 s 串口 OTA 窗口 → 传输完成后 `APPLY` 标记 pending 并复位 → `boot_go` 验签、交换、跳转 → 应用自检通过并稳定运行 5 秒后确认；失败则下次启动自动回滚。上位机在 APPLY 后等待约 15 秒再回连校验运行版本。

## 🗺️ Flash 分区

| 区域 | 扇区 | 地址 | 大小 |
| --- | --- | --- | --- |
| Bootloader | 0–4 | `0x08000000` | 128 KB |
| Primary | 5–7 | `0x08020000` | 384 KB |
| Secondary | 8–10 | `0x08080000` | 384 KB |
| Scratch | 11 | `0x080E0000` | 128 KB |

镜像头 `0x200` 字节，应用向量表位于 `0x08020200`，满足 VTOR 512 字节对齐。

## 📡 串口 OTA 协议

`0x7E | TYPE | SEQ | LEN(2) | PAYLOAD | CRC16(2) | 0x7E`，`0x7E`/`0x7D` 转义，CRC16-CCITT；主机每帧等待 ACK。

| 方向 | 帧 | 说明 |
| --- | --- | --- |
| H→D | `START` | 擦除 secondary 并从偏移 0 开始 |
| H→D | `DATA` | 数据块，带序号与偏移 |
| H→D | `END` | 校验 CRC32 / SHA-256 / 镜像头与版本 |
| H→D | `APPLY` | 标记 pending、ACK 后复位 |
| H→D | `QUERY` | 读取 STATUS |
| H→D | `EXIT` | 提前退出 OTA 窗口 |
| D→H | `ACK` / `NACK` | 应答与失败原因 |
| D→H | `STATUS` | 44 B：协议/引导版本、设备 UID、槽大小、swap 状态、安全计数器 |

## 🔐 密钥与安全

- 公钥在 [`keys.c`](Keil_OTA_Boot/MCUBoot/port/keys.c)，替换后需重新烧写 bootloader，旧签名镜像将失效
- 防回滚依赖镜像安全计数器（`--security-counter`）与设备 OTP 单调计数，计数器只在镜像确认后前移，失败仍可回退
- 串口 OTA 的 END 阶段会提前比较安全计数，低于设备值直接 NACK，避免“写入成功但 Boot 拒绝启动”
- 版本防降级是上位机策略层检查，可开关；安全边界仍是 OTP 计数器
- 生产环境建议对 bootloader 区启用 WRP/RDP，并评估镜像加密与 FIH

## ⚠️ 已知限制

- 单镜像（`MCUBOOT_IMAGE_NUMBER=1`），scratch swap 需额外 128 KB
- 未启用镜像加密与 FIH；boot 阶段看门狗仍为空实现（擦除时 CPU 停顿，超时需大于约 4 s）
- 生产环境尚未启用 WRP/RDP，需在量产配置中打开

## 📄 License

[GPL-3.0](LICENSE)。MCUboot、tinycrypt 等第三方组件遵循其上游许可证。
