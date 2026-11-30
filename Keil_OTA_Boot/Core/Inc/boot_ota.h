/**
  ******************************************************************************
  * @file    boot_ota.h
  * @brief   Bootloader 侧串口 OTA 接收器。
  *
  * 应用不再负责接收固件。主机请求升级时，应用只把 BOOT_OTA_REQUEST_MAGIC
  * 写入 RTC 备份寄存器并复位；bootloader 检测到该标志后清除它，并在
  * USART2 上提供同一套 0x7E 帧协议：镜像直接写入 secondary 槽，校验后
  * 标记为 pending。
  ******************************************************************************
  */
#ifndef __BOOT_OTA_H__
#define __BOOT_OTA_H__

#include <stdint.h>

/* 必须与应用工程中的 APP_BOOT_OTA_MAGIC 保持一致。 */
#define BOOT_OTA_REQUEST_MAGIC  0x4F544152UL  /* 'OTAR' */

/* 应用请求 OTA 后，若主机一直没有通信，bootloader 保持 OTA 服务的时间
 * （此时应用仍然有效，超时后可以正常启动）。 */
#define BOOT_OTA_IDLE_TIMEOUT_MS  30000U

/* 应用请求进入 bootloader OTA 模式时返回 1。 */
int boot_ota_requested(void);

/* 清除请求标志，使下次复位正常启动。 */
void boot_ota_clear_request(void);

/**
  * @brief 在 USART2 上运行串口 OTA 协议，直到会话结束。
  * @param idle_timeout_ms  无通信时等待多久后返回调用方，以便启动已有镜像。
  *                         传 0 表示永久等待（恢复模式：没有可启动的应用）。
  *
  * 收到 APPLY 时，该函数把 secondary 镜像标记为 pending、发送 ACK 并复位
  * MCU，此路径不会返回。
  *
  * 在正常（应用请求）模式下，主机可以在 QUERY 之后发送 EXIT 帧，立即离开
  * OTA 窗口并启动应用；恢复模式下（idle_timeout_ms == 0）EXIT 会被拒绝。
  */
void boot_ota_run(uint32_t idle_timeout_ms);

#endif /* __BOOT_OTA_H__ */
