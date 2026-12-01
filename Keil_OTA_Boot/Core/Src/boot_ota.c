/*
 * Bootloader 侧串口 OTA 接收器。
 *
 * 沿用应用原先实现的 0x7E 帧协议，移到 bootloader 中执行，这样即使应用
 * 缺失或损坏也能完成升级：
 *
 *   0x7E | TYPE | SEQ | LEN(2, LE) | PAYLOAD | CRC16(2, LE) | 0x7E
 *   0x7E 转义为 0x7D 0x5E，0x7D 转义为 0x7D 0x5D。
 *   CRC16 = CCITT-FALSE（多项式 0x1021，初值 0xFFFF），覆盖 TYPE..PAYLOAD。
 *
 * 不使用 COBS 类成帧：主机每发完 START/DATA/END 都等待 ACK，因此 UART
 * 可以轮询读取——开始写 flash 时一帧的所有字节都已到达。
 *
 * 镜像写入 secondary 槽，校验 CRC32、SHA-256 和 MCUboot 头 magic 后
 * 标记为 pending。签名校验和真正的 swap 仍由 MCUboot（boot_go）完成。
 *
 * 协议 v4：QUERY 返回 44 字节 STATUS 帧，包含协议/引导版本、设备 UID、
 * 槽大小、swap 状态和 OTP 安全计数器（防回滚）。START 新增 44 字节格式
 * （总长 + CRC32 + 偏移 + 前缀 SHA-256），支持从已写偏移继续传输；8 字节
 * 旧格式仍兼容，表示从 0 全量开始。EXIT 用于在应用请求的正常 OTA 窗口中
 * 提前退出，让主机升级后立即校验运行镜像，而不必等空闲超时。
 */
#include <string.h>

#include "boot_ota.h"
#include "main.h"
#include "usart.h"
#include "flash_map_backend/flash_map_backend.h"
#include "sysflash/sysflash.h"
#include "bootutil/bootutil_public.h"
#include "bootutil/security_cnt.h"
#include "tinycrypt/sha256.h"
#include "mcuboot_config/mcuboot_logging.h"

/* ---------------------------------------------------------------------- */
/* 协议常量（必须与上位机保持一致）                                       */
/* ---------------------------------------------------------------------- */
#define OTA_SOF                 0x7E
#define OTA_ESC                 0x7D
#define OTA_ESC_XOR             0x20

/* 主机 -> 设备 */
#define OTA_FRAME_START         0x01
#define OTA_FRAME_DATA          0x02
#define OTA_FRAME_END           0x03
#define OTA_FRAME_APPLY         0x04
#define OTA_FRAME_ABORT         0x05
#define OTA_FRAME_QUERY         0x06
#define OTA_FRAME_EXIT          0x07

/* 设备 -> 主机 */
#define OTA_FRAME_ACK           0x81
#define OTA_FRAME_NACK          0x82
#define OTA_FRAME_STATUS        0x83

/* 协议 v4：STATUS 布局与 v3 相同，START 新增 44 字节“偏移 + 前缀 SHA-256”续传语义。 */
#define OTA_PROTOCOL_VERSION    4U
#define OTA_BOOT_VERSION        0x01000000UL  /* 1.0.0 (0xMMmmRRRR) */
#define OTA_STATUS_LEN          44U

/* ACK 码 / NACK 原因 */
#define OTA_ERR_NONE            0
#define OTA_ERR_PARAM           1
#define OTA_ERR_ERASE           2
#define OTA_ERR_WRITE           3
#define OTA_ERR_OFFSET          4
#define OTA_ERR_VERIFY          5
#define OTA_ERR_NO_SESSION      6
#define OTA_ERR_BUSY            7
#define OTA_ERR_TOO_BIG         8
#define OTA_ERR_SEC_CNT         9
#define OTA_ERR_RESUME          10

#define OTA_STATE_IDLE          0
#define OTA_STATE_RECEIVING     1
#define OTA_STATE_READY         2

#define OTA_MAX_PAYLOAD         1024
#define OTA_DATA_MIN            8
#define OTA_VERIFY_BUF_SIZE     256U
/* TYPE + SEQ + LEN + PAYLOAD + CRC16 */
#define OTA_MAX_FRAME           (5 + OTA_MAX_PAYLOAD + 2)
/* 设备侧帧只携带小负载（ACK/NACK/STATUS v4 = 44 B）。 */
#define OTA_TX_MAX_PAYLOAD      64

/* MCUboot 镜像头 magic，小端序，位于 secondary 槽偏移 0。 */
#define OTA_IMAGE_MAGIC         0x96F3B83DU

/* 丢弃中途停止的残帧，避免把下一帧的起始字节吞掉。 */
#define OTA_FRAME_TIMEOUT_MS    300U
/* 会话打开期间，为 START 的长扇区擦除留出超时余量。 */
#define OTA_SESSION_TIMEOUT_MS  120000U

/* ---------------------------------------------------------------------- */
/* 状态                                                                   */
/* ---------------------------------------------------------------------- */
static uint8_t  frame_buf[OTA_MAX_FRAME];
/* 断点续传前缀校验 / 后续 END 验签共用的分块读取缓冲。 */
static uint8_t  verify_buf[OTA_VERIFY_BUF_SIZE];
static uint16_t frame_len;
static uint8_t  in_frame;
static uint8_t  escaped;
static uint8_t  frame_overflow;
static uint32_t last_byte_tick;

static uint8_t  ota_state;
static uint32_t img_total;
static uint32_t img_next;
static uint32_t img_crc_expect;
static uint32_t img_crc_run;
static struct tc_sha256_state_struct img_sha;
static const struct flash_area *img_fa;

/* EXIT 让主机从正常（应用请求的）OTA 会话立即返回，而不必等待空闲超时；
 * 恢复模式下不生效，因为那里没有可启动的镜像可以返回。 */
static uint8_t  ota_allow_exit;
static uint8_t  ota_exit_requested;

/* ---------------------------------------------------------------------- */
/* 辅助函数                                                               */
/* ---------------------------------------------------------------------- */
static uint16_t crc16_ccitt(const uint8_t *data, uint32_t len)
{
    uint16_t crc = 0xFFFFU;
    uint32_t i;
    int bit;

    for (i = 0; i < len; i++) {
        crc ^= (uint16_t)((uint16_t)data[i] << 8);
        for (bit = 0; bit < 8; bit++) {
            if (crc & 0x8000U) {
                crc = (uint16_t)(((uint32_t)crc << 1) ^ 0x1021U);
            } else {
                crc = (uint16_t)((uint32_t)crc << 1);
            }
        }
    }
    return crc;
}

/* IEEE 802.3 CRC32，反射多项式 0xEDB88320。初值 0xFFFFFFFF，
 * 结束时再与 0xFFFFFFFF 异或。 */
static uint32_t crc32_update(uint32_t crc, const uint8_t *data, uint32_t len)
{
    uint32_t i;
    int bit;

    for (i = 0; i < len; i++) {
        crc ^= data[i];
        for (bit = 0; bit < 8; bit++) {
            crc = (crc >> 1) ^ (0xEDB88320U & (uint32_t)(-(int32_t)(crc & 1U)));
        }
    }
    return crc;
}

static uint32_t rd_le32(const uint8_t *p)
{
    return (uint32_t)p[0] |
           ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static void wr_le32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v & 0xFFU);
    p[1] = (uint8_t)((v >> 8) & 0xFFU);
    p[2] = (uint8_t)((v >> 16) & 0xFFU);
    p[3] = (uint8_t)((v >> 24) & 0xFFU);
}

/* 在 USART2 上组帧、转义并发送一帧。 */
static void ota_send(uint8_t type, uint8_t seq, const uint8_t *payload,
                     uint16_t len)
{
    uint8_t raw[6 + OTA_TX_MAX_PAYLOAD];
    uint8_t wire[2U * (6 + OTA_TX_MAX_PAYLOAD) + 2U];
    uint16_t n = 0;
    uint16_t m = 0;
    uint16_t crc;
    uint16_t i;

    if (len > OTA_TX_MAX_PAYLOAD) {
        return;
    }

    raw[n++] = type;
    raw[n++] = seq;
    raw[n++] = (uint8_t)(len & 0xFFU);
    raw[n++] = (uint8_t)(len >> 8);
    for (i = 0; i < len; i++) {
        raw[n++] = payload[i];
    }
    crc = crc16_ccitt(raw, n);
    raw[n++] = (uint8_t)(crc & 0xFFU);
    raw[n++] = (uint8_t)(crc >> 8);

    wire[m++] = OTA_SOF;
    for (i = 0; i < n; i++) {
        if (raw[i] == OTA_SOF || raw[i] == OTA_ESC) {
            wire[m++] = OTA_ESC;
            wire[m++] = (uint8_t)(raw[i] ^ OTA_ESC_XOR);
        } else {
            wire[m++] = raw[i];
        }
    }
    wire[m++] = OTA_SOF;

    (void)HAL_UART_Transmit(&huart2, wire, m, 200);
}

static void ota_ack(uint8_t seq, uint8_t code, uint32_t next_offset)
{
    uint8_t p[5];

    p[0] = code;
    wr_le32(&p[1], next_offset);
    ota_send(OTA_FRAME_ACK, seq, p, sizeof(p));
}

static void ota_nack(uint8_t seq, uint8_t reason, uint32_t expected_offset)
{
    uint8_t p[5];

    p[0] = reason;
    wr_le32(&p[1], expected_offset);
    ota_send(OTA_FRAME_NACK, seq, p, sizeof(p));
}

/*
 * 从 MCUboot 镜像头读取版本号：
 *   magic(4) load_addr(4) hdr_size(2) protect_tlv_size(2)
 *   img_size(4) flags(4) version 位于偏移 20（major、minor、rev 小端 16 位、build）。
 * 返回 0xMMmmRRRR；槽内没有有效镜像时返回 0。
 */
static uint32_t slot_version(uint8_t area_id)
{
    const struct flash_area *fa;
    uint8_t v[4];
    uint32_t magic;
    uint32_t ver = 0;

    if (flash_area_open(area_id, &fa) != 0) {
        return 0;
    }
    if (flash_area_read(fa, 0, &magic, sizeof(magic)) == 0 &&
        magic == OTA_IMAGE_MAGIC &&
        flash_area_read(fa, 20, v, sizeof(v)) == 0) {
        ver = ((uint32_t)v[0] << 24) | ((uint32_t)v[1] << 16) |
              ((uint32_t)v[3] << 8) | (uint32_t)v[2];
    }
    flash_area_close(fa);
    return ver;
}

#ifdef MCUBOOT_HW_ROLLBACK_PROT
/*
 * 接收传输前，先比较镜像中受签名保护的安全计数器与 OTP 计数器。
 * MCUboot 在 swap 前会用完整签名校验再做一次；这里提前检查是为了让主机
 * 得到明确的错误，而不是上传成功、设备却拒绝启动该镜像。
 */
static int ota_image_security_ok(const struct flash_area *fa)
{
    struct image_header hdr;
    struct image_tlv_iter it;
    uint32_t off;
    uint16_t len;
    uint16_t type;
    uint32_t img_cnt;
    fih_int nv_cnt;
    fih_ret frc;

    if (flash_area_read(fa, 0, &hdr, sizeof(hdr)) != 0 ||
        hdr.ih_magic != OTA_IMAGE_MAGIC ||
        hdr.ih_protect_tlv_size == 0U) {
        return -1;
    }
    if (bootutil_tlv_iter_begin(&it, &hdr, fa, IMAGE_TLV_SEC_CNT, true) != 0 ||
        bootutil_tlv_iter_next(&it, &off, &len, &type) != 0 ||
        type != IMAGE_TLV_SEC_CNT ||
        len != sizeof(img_cnt) ||
        flash_area_read(fa, off, &img_cnt, sizeof(img_cnt)) != 0) {
        return -1;
    }

    frc = boot_nv_security_counter_get(0, &nv_cnt);
    if (FIH_NOT_EQ(frc, FIH_SUCCESS)) {
        return -1;
    }
    if (img_cnt < (uint32_t)fih_int_decode(nv_cnt)) {
        MCUBOOT_LOG_ERR("OTA security counter %u < device %u",
                        (unsigned)img_cnt, (unsigned)fih_int_decode(nv_cnt));
        return -1;
    }
    frc = boot_nv_security_counter_is_update_possible(0, img_cnt);
    if (FIH_NOT_EQ(frc, FIH_SUCCESS)) {
        MCUBOOT_LOG_ERR("OTA security counter %u exceeds OTP capacity",
                        (unsigned)img_cnt);
        return -1;
    }
    return 0;
}
#endif

static void ota_session_reset(void)
{
    ota_state = OTA_STATE_IDLE;
    img_total = 0;
    img_next = 0;
    img_crc_expect = 0;
    img_crc_run = 0xFFFFFFFFU;
    if (img_fa != NULL) {
        flash_area_close(img_fa);
        img_fa = NULL;
    }
}

/*
 * 只擦除传输真正需要的区域：镜像覆盖到的所有扇区，加上槽的最后一个扇区。
 * MCUboot 的 trailer（swap 标志 + magic）位于槽尾；boot_set_pending()
 * 只编程、不擦除它，而 swap 之后 secondary 槽还残留上一个镜像的 trailer，
 * 所以这个扇区必须每次擦除。
 */
static int ota_erase_image(const struct flash_area *fa, uint32_t total)
{
    struct flash_sector sectors[MCUBOOT_MAX_IMG_SECTORS];
    uint32_t cnt = MCUBOOT_MAX_IMG_SECTORS;
    uint32_t erase_end = 0U;
    uint32_t i;

    if (flash_area_get_sectors(fa->fa_id, &cnt, sectors) != 0 || cnt == 0U) {
        return -1;
    }

    for (i = 0U; i < cnt; i++) {
        if (sectors[i].fs_off < total) {
            erase_end = sectors[i].fs_off + sectors[i].fs_size;
        }
    }
    if (erase_end == 0U) {
        return -1;
    }

    if (flash_area_erase(fa, 0U, erase_end) != 0) {
        return -1;
    }

    /* 镜像未覆盖到槽尾时，trailer 扇区是独立的一块。 */
    if (sectors[cnt - 1U].fs_off >= total) {
        if (flash_area_erase(fa, sectors[cnt - 1U].fs_off,
                             sectors[cnt - 1U].fs_size) != 0) {
            return -1;
        }
    }

    return 0;
}

/* ---------------------------------------------------------------------- */
/* 帧处理                                                                 */
/* ---------------------------------------------------------------------- */
static void ota_handle_start(uint8_t seq, const uint8_t *p, uint16_t len)
{
    uint32_t total;
    uint32_t crc;
    uint32_t offset = 0U;
    uint8_t prefix_sha[TC_SHA256_DIGEST_SIZE] = {0};
    uint32_t old_total = 0U;
    uint32_t old_next = 0U;
    uint32_t magic;
    uint32_t crc_prefix;
    uint32_t pos;
    uint32_t chunk;
    struct tc_sha256_state_struct prefix_state;
    uint8_t digest[TC_SHA256_DIGEST_SIZE];

    if (len == 8U) {
        total = rd_le32(&p[0]);
        crc = rd_le32(&p[4]);
    } else if (len == 44U) {
        total = rd_le32(&p[0]);
        crc = rd_le32(&p[4]);
        offset = rd_le32(&p[8]);
        memcpy(prefix_sha, &p[12], sizeof(prefix_sha));
    } else {
        ota_nack(seq, OTA_ERR_PARAM, img_next);
        return;
    }

    if (ota_state == OTA_STATE_READY) {
        ota_nack(seq, OTA_ERR_BUSY, img_next);
        return;
    }

    if (ota_state == OTA_STATE_RECEIVING) {
        old_total = img_total;
        old_next = img_next;
        /* offset=0 允许重新开始；续传必须总长一致且不能越过已写偏移。 */
        if (offset != 0U &&
            (total != old_total || offset > old_next)) {
            ota_session_reset();
            ota_nack(seq, OTA_ERR_RESUME, 0);
            return;
        }
        ota_session_reset();
    }

    if (flash_area_open(FLASH_AREA_IMAGE_SECONDARY(0), &img_fa) != 0 ||
        img_fa == NULL) {
        img_fa = NULL;
        ota_nack(seq, OTA_ERR_PARAM, 0);
        return;
    }
    if (total <= MCUBOOT_APP_HEADER_SIZE || total > img_fa->fa_size ||
        offset > total) {
        ota_nack(seq, (total > img_fa->fa_size) ? OTA_ERR_TOO_BIG
                                                : OTA_ERR_PARAM, 0);
        flash_area_close(img_fa);
        img_fa = NULL;
        return;
    }

    if (offset == 0U) {
        /* 只擦除本镜像占用的扇区，加上槽尾扇区——MCUboot 的 trailer 就在那里
         * （boot_set_pending() 只编程、不擦除）。整槽镜像仍会擦满三个 128 KB
         * 扇区，最坏情况由主机 30 s 的 START 超时兜底。 */
        MCUBOOT_LOG_INF("OTA START size=%u", (unsigned)total);
        if (ota_erase_image(img_fa, total) != 0) {
            ota_nack(seq, OTA_ERR_ERASE, 0);
            flash_area_close(img_fa);
            img_fa = NULL;
            return;
        }

        img_total = total;
        img_next = 0;
        img_crc_expect = crc;
        img_crc_run = 0xFFFFFFFFU;
        (void)tc_sha256_init(&img_sha);
        ota_state = OTA_STATE_RECEIVING;

        ota_ack(seq, OTA_ERR_NONE, 0);
        return;
    }

    /* 断点续传：校验已写入前缀，重建 CRC/SHA 运行状态，不擦除 Flash。 */
    if (offset < 4U) {
        ota_session_reset();
        ota_nack(seq, OTA_ERR_RESUME, 0);
        return;
    }
    if (flash_area_read(img_fa, 0U, &magic, sizeof(magic)) != 0 ||
        magic != OTA_IMAGE_MAGIC) {
        ota_session_reset();
        ota_nack(seq, OTA_ERR_RESUME, 0);
        return;
    }

    crc_prefix = 0xFFFFFFFFU;
    (void)tc_sha256_init(&img_sha);
    pos = 0U;
    while (pos < offset) {
        chunk = offset - pos;
        if (chunk > OTA_VERIFY_BUF_SIZE) {
            chunk = OTA_VERIFY_BUF_SIZE;
        }
        if (flash_area_read(img_fa, pos, verify_buf, chunk) != 0) {
            ota_session_reset();
            ota_nack(seq, OTA_ERR_RESUME, 0);
            return;
        }
        crc_prefix = crc32_update(crc_prefix, verify_buf, chunk);
        (void)tc_sha256_update(&img_sha, verify_buf, chunk);
        pos += chunk;
    }

    /* final 会修改上下文，用副本生成摘要，img_sha 继续保留为运行状态。 */
    prefix_state = img_sha;
    (void)tc_sha256_final(digest, &prefix_state);
    if (memcmp(digest, prefix_sha, sizeof(digest)) != 0) {
        ota_session_reset();
        ota_nack(seq, OTA_ERR_RESUME, 0);
        MCUBOOT_LOG_ERR("OTA RESUME prefix mismatch at %u/%u",
                        (unsigned)offset, (unsigned)total);
        return;
    }

    img_total = total;
    img_next = offset;
    img_crc_expect = crc;
    img_crc_run = crc_prefix;
    ota_state = OTA_STATE_RECEIVING;

    ota_ack(seq, OTA_ERR_NONE, offset);
    MCUBOOT_LOG_INF("OTA RESUME offset=%u total=%u",
                    (unsigned)offset, (unsigned)total);
}

static void ota_handle_data(uint8_t seq, const uint8_t *p, uint16_t len)
{
    uint32_t offset;
    uint32_t data_len;

    if (ota_state != OTA_STATE_RECEIVING) {
        ota_nack(seq, OTA_ERR_NO_SESSION, img_next);
        return;
    }
    if (len < 4 + OTA_DATA_MIN || len > 4 + OTA_MAX_PAYLOAD) {
        ota_nack(seq, OTA_ERR_PARAM, img_next);
        return;
    }

    offset = rd_le32(&p[0]);
    data_len = (uint32_t)len - 4U;

    if (offset > img_total || data_len > img_total - offset) {
        ota_nack(seq, OTA_ERR_PARAM, img_next);
        return;
    }

    if (offset == img_next) {
        if (flash_area_write(img_fa, offset, &p[4], data_len) != 0) {
            ota_nack(seq, OTA_ERR_WRITE, img_next);
            return;
        }
        img_crc_run = crc32_update(img_crc_run, &p[4], data_len);
        (void)tc_sha256_update(&img_sha, &p[4], data_len);
        img_next += data_len;
        ota_ack(seq, OTA_ERR_NONE, img_next);
    } else if (offset < img_next && data_len <= img_next - offset) {
        /* 已写入数据的重传：只重新 ACK，不重复写。 */
        ota_ack(seq, OTA_ERR_NONE, img_next);
    } else {
        ota_nack(seq, OTA_ERR_OFFSET, img_next);
    }
}

static void ota_handle_end(uint8_t seq, const uint8_t *p, uint16_t len)
{
    uint8_t digest[TC_SHA256_DIGEST_SIZE];
    uint32_t total;
    uint32_t crc;
    uint32_t magic;
    uint32_t expected;

    if (ota_state != OTA_STATE_RECEIVING) {
        ota_nack(seq, OTA_ERR_NO_SESSION, img_next);
        return;
    }
    if (len != 40) {
        ota_nack(seq, OTA_ERR_PARAM, img_next);
        return;
    }

    total = rd_le32(&p[0]);
    crc = rd_le32(&p[4]);
    (void)tc_sha256_final(digest, &img_sha);
    expected = img_next;

    if (total != img_total ||
        expected != img_total ||
        crc != img_crc_expect ||
        crc != (img_crc_run ^ 0xFFFFFFFFU) ||
        memcmp(digest, &p[8], TC_SHA256_DIGEST_SIZE) != 0 ||
        flash_area_read(img_fa, 0, &magic, sizeof(magic)) != 0 ||
        magic != OTA_IMAGE_MAGIC) {
        ota_session_reset();
        ota_nack(seq, OTA_ERR_VERIFY, expected);
        MCUBOOT_LOG_ERR("OTA verify failed at %u/%u",
                        (unsigned)expected, (unsigned)total);
        return;
    }

#ifdef MCUBOOT_HW_ROLLBACK_PROT
    if (ota_image_security_ok(img_fa) != 0) {
        ota_session_reset();
        ota_nack(seq, OTA_ERR_SEC_CNT, expected);
        return;
    }
#endif

    ota_state = OTA_STATE_READY;
    ota_ack(seq, OTA_ERR_NONE, img_total);
    MCUBOOT_LOG_INF("OTA image verified, ready to apply");
}

static void ota_handle_apply(uint8_t seq, uint16_t len)
{
    if (len != 0) {
        ota_nack(seq, OTA_ERR_PARAM, img_next);
        return;
    }
    if (ota_state == OTA_STATE_RECEIVING) {
        ota_nack(seq, OTA_ERR_BUSY, img_next);
        return;
    }
    if (ota_state != OTA_STATE_READY) {
        ota_nack(seq, OTA_ERR_NO_SESSION, img_next);
        return;
    }

    if (boot_set_pending(0) != 0) {
        ota_nack(seq, OTA_ERR_WRITE, img_next);
        return;
    }

    ota_ack(seq, OTA_ERR_NONE, img_next);
    MCUBOOT_LOG_INF("OTA apply accepted, rebooting");
    HAL_Delay(50);
    NVIC_SystemReset();
}

static void ota_handle_abort(uint8_t seq)
{
    uint32_t received = img_next;

    ota_session_reset();
    ota_ack(seq, OTA_ERR_NONE, 0);
    MCUBOOT_LOG_INF("OTA aborted at %u", (unsigned)received);
}

/*
 * STATUS v4 布局（44 字节，小端；布局与 v3 相同）：
 *   [0]  协议版本                 [1]  OTA 状态
 *   [2]  活动槽（0=primary）      [3]  boot_swap_type()
 *   [4]  会话偏移                 [8]  会话总长
 *   [12] primary 版本             [16] secondary 版本
 *   [20] 槽大小                   [24] 设备 UID（3 x u32）
 *   [36] bootloader 版本          [40] 设备安全计数器（OTP）
 */
static void ota_handle_query(uint8_t seq)
{
    uint8_t p[OTA_STATUS_LEN];
    const struct flash_area *fa = NULL;
    uint32_t primary_ver;
    uint32_t secondary_ver;
    uint32_t slot_size = 0;
    uint32_t swap_type;
    uint32_t sec_cnt = 0;
    fih_int nv_cnt;
    fih_ret frc;

    primary_ver = slot_version(FLASH_AREA_IMAGE_PRIMARY(0));
    secondary_ver = slot_version(FLASH_AREA_IMAGE_SECONDARY(0));
    if (flash_area_open(FLASH_AREA_IMAGE_SECONDARY(0), &fa) == 0 &&
        fa != NULL) {
        slot_size = (uint32_t)fa->fa_size;
        flash_area_close(fa);
    }
    swap_type = (uint32_t)boot_swap_type();
    frc = boot_nv_security_counter_get(0, &nv_cnt);
    if (FIH_EQ(frc, FIH_SUCCESS)) {
        sec_cnt = (uint32_t)fih_int_decode(nv_cnt);
    }

    p[0] = (uint8_t)OTA_PROTOCOL_VERSION;
    p[1] = ota_state;
    /* 本移植始终从 primary 槽执行应用。 */
    p[2] = (primary_ver != 0U) ? 0U : 0xFFU;
    p[3] = (uint8_t)swap_type;
    wr_le32(&p[4], img_next);
    wr_le32(&p[8], img_total);
    wr_le32(&p[12], primary_ver);
    wr_le32(&p[16], secondary_ver);
    wr_le32(&p[20], slot_size);
    wr_le32(&p[24], HAL_GetUIDw0());
    wr_le32(&p[28], HAL_GetUIDw1());
    wr_le32(&p[32], HAL_GetUIDw2());
    wr_le32(&p[36], OTA_BOOT_VERSION);
    wr_le32(&p[40], sec_cnt);

    ota_send(OTA_FRAME_STATUS, seq, p, sizeof(p));
}

/*
 * EXIT：回 ACK 并离开正常 OTA 窗口，让调用方立即启动应用。仅在
 * 应用请求模式的空闲状态下有效；恢复模式会一直保持服务。
 */
static void ota_handle_exit(uint8_t seq, uint16_t len)
{
    if (len != 0) {
        ota_nack(seq, OTA_ERR_PARAM, img_next);
        return;
    }
    if (!ota_allow_exit || ota_state != OTA_STATE_IDLE) {
        ota_nack(seq, OTA_ERR_BUSY, img_next);
        return;
    }

    ota_ack(seq, OTA_ERR_NONE, 0);
    ota_exit_requested = 1;
}

static void ota_handle_frame(void)
{
    uint8_t type;
    uint8_t seq;
    uint16_t len;
    uint16_t crc_rx;
    uint16_t crc_calc;

    if (frame_overflow || frame_len < 6) {
        return;
    }

    len = (uint16_t)((uint16_t)frame_buf[2] |
                     ((uint16_t)frame_buf[3] << 8));
    if (len > OTA_MAX_PAYLOAD || (uint16_t)(len + 6) != frame_len) {
        return;
    }

    crc_rx = (uint16_t)((uint16_t)frame_buf[frame_len - 2] |
                        ((uint16_t)frame_buf[frame_len - 1] << 8));
    crc_calc = crc16_ccitt(frame_buf, (uint32_t)(frame_len - 2));
    if (crc_rx != crc_calc) {
        /* 主机在 ACK 超时后会重试。 */
        return;
    }

    type = frame_buf[0];
    seq = frame_buf[1];

    switch (type) {
    case OTA_FRAME_START:
        ota_handle_start(seq, &frame_buf[4], len);
        break;
    case OTA_FRAME_DATA:
        ota_handle_data(seq, &frame_buf[4], len);
        break;
    case OTA_FRAME_END:
        ota_handle_end(seq, &frame_buf[4], len);
        break;
    case OTA_FRAME_APPLY:
        ota_handle_apply(seq, len);
        break;
    case OTA_FRAME_ABORT:
        ota_handle_abort(seq);
        break;
    case OTA_FRAME_QUERY:
        ota_handle_query(seq);
        break;
    case OTA_FRAME_EXIT:
        ota_handle_exit(seq, len);
        break;
    default:
        ota_nack(seq, OTA_ERR_PARAM, img_next);
        break;
    }
}

/* ---------------------------------------------------------------------- */
/* 字节级接收                                                             */
/* ---------------------------------------------------------------------- */
static void ota_feed_byte(uint8_t b)
{
    if (!in_frame) {
        if (b == OTA_SOF) {
            in_frame = 1;
            escaped = 0;
            frame_overflow = 0;
            frame_len = 0;
        }
        return; /* 非帧内的普通文本字节直接忽略 */
    }

    if (escaped) {
        b = (uint8_t)(b ^ OTA_ESC_XOR);
        escaped = 0;
    } else if (b == OTA_ESC) {
        escaped = 1;
        return;
    } else if (b == OTA_SOF) {
        /* SOF 既可能是本帧结束，也可能是下一帧开始。
         * 只提交完整的候选帧，否则从这个 SOF 重新开始。 */
        if (frame_len >= 6) {
            ota_handle_frame();
        }
        escaped = 0;
        frame_overflow = 0;
        frame_len = 0;
        return;
    }

    if (frame_len < sizeof(frame_buf)) {
        frame_buf[frame_len++] = b;
    } else {
        frame_overflow = 1;
    }
}

/* 无中断地从 USART2 轮询一个字节（bootloader 为单线程）。 */
static int uart_get_byte(uint8_t *b)
{
    uint32_t sr = USART2->SR;

    if ((sr & USART_SR_RXNE) != 0U) {
        *b = (uint8_t)(USART2->DR & 0xFFU);
        return 1;
    }
    if ((sr & USART_SR_ORE) != 0U) {
        /* 先读 SR 再读 DR 可清除溢出标志。 */
        (void)USART2->DR;
    }
    return 0;
}

/* ---------------------------------------------------------------------- */
/* 公开接口                                                               */
/* ---------------------------------------------------------------------- */
int boot_ota_requested(void)
{
    __HAL_RCC_PWR_CLK_ENABLE();
    HAL_PWR_EnableBkUpAccess();
    return (RTC->BKP0R == BOOT_OTA_REQUEST_MAGIC) ? 1 : 0;
}

void boot_ota_clear_request(void)
{
    __HAL_RCC_PWR_CLK_ENABLE();
    HAL_PWR_EnableBkUpAccess();
    RTC->BKP0R = 0U;
}

void boot_ota_run(uint32_t idle_timeout_ms)
{
    uint32_t last_activity = HAL_GetTick();

    ota_session_reset();
    in_frame = 0;
    escaped = 0;
    frame_overflow = 0;
    frame_len = 0;
    last_byte_tick = last_activity;
    ota_allow_exit = (idle_timeout_ms != 0U) ? 1U : 0U;
    ota_exit_requested = 0U;

    MCUBOOT_LOG_INF("Serial OTA mode (protocol v%u), waiting for host on USART2",
                    (unsigned)OTA_PROTOCOL_VERSION);

    for (;;) {
        uint8_t b;

        while (uart_get_byte(&b)) {
            last_activity = HAL_GetTick();
            last_byte_tick = last_activity;
            ota_feed_byte(b);
        }

        if (ota_exit_requested) {
            MCUBOOT_LOG_INF("Host requested boot, leaving serial OTA mode");
            ota_session_reset();
            return;
        }

        if (in_frame &&
            (uint32_t)(HAL_GetTick() - last_byte_tick) > OTA_FRAME_TIMEOUT_MS) {
            in_frame = 0;
            escaped = 0;
            frame_overflow = 0;
            frame_len = 0;
        }

        if (idle_timeout_ms != 0U) {
            uint32_t limit = (ota_state == OTA_STATE_IDLE)
                                 ? idle_timeout_ms
                                 : OTA_SESSION_TIMEOUT_MS;

            if ((uint32_t)(HAL_GetTick() - last_activity) >= limit) {
                if (ota_state != OTA_STATE_IDLE) {
                    ota_session_reset();
                }
                MCUBOOT_LOG_INF("Serial OTA idle timeout, leaving OTA mode");
                return;
            }
        }
    }
}
