#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <linux/spi/spidev.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <termios.h>
#include <unistd.h>

/* Hardware Address Map (matching config.dts) */
#define SRC_MEM_BASE  0x40000000u
#define SRC_MEM_SIZE  0x4000u
#define GPIO_BASE     0x40004000u
#define GPIO_SIZE     0x1000u
#define DMA_BASE      0x40005000u
#define DMA_SIZE      0x1000u
#define FILTER_BASE   0x40007000u
#define FILTER_SIZE   0x1000u
#define DST_MEM_BASE  0x40010000u
#define DST_MEM_SIZE  0x4000u

/* RGB Filter & Geometric Warp Register Offsets (matching config.gtr) */
#define FILTER_OFF_R      0x00u
#define FILTER_OFF_G      0x04u
#define FILTER_OFF_B      0x08u
#define FILTER_ROT_DEG    0x0Cu
#define FILTER_DISTORT_K1 0x10u
#define FILTER_KEYSTONE   0x14u
#define FILTER_SHARPNESS  0x18u
#define FILTER_MOSAIC     0x1Cu

#define DEFAULT_OFF_R 64u
#define DEFAULT_OFF_G 24u
#define DEFAULT_OFF_B 8u
#define OOB_PIXEL     0x00080C14u

/* PG021 AXI DMA Simple-Mode Register Offsets */
#define MM2S_DMACR    0x00u
#define MM2S_DMASR    0x04u
#define MM2S_SA       0x18u
#define MM2S_LENGTH   0x28u
#define S2MM_DMACR    0x30u
#define S2MM_DMASR    0x34u
#define S2MM_DA       0x48u
#define S2MM_LENGTH   0x58u

/* PG021 Bit Definitions */
#define DMACR_RS        (1u << 0)
#define DMACR_RESET     (1u << 2)
#define DMACR_IOC_IRQEN (1u << 12)
#define DMACR_ERR_IRQEN (1u << 14)

#define DMASR_IDLE      (1u << 1)
#define DMASR_INT_ERR   (1u << 4)
#define DMASR_DEC_ERR   (1u << 6)
#define DMASR_IOC_IRQ   (1u << 12)
#define DMASR_ERR_IRQ   (1u << 14)
#define DMASR_ERR_MASK  (DMASR_INT_ERR | DMASR_DEC_ERR)
#define DMASR_IRQ_MASK  0x7000u

/* Test Image Geometry (64x64 XRGB32 = 16 KiB) */
#define IMG_W         64
#define IMG_H         64
#define IMG_PIXELS    (IMG_W * IMG_H)
#define IMG_BYTES     (IMG_PIXELS * 4u)

#define HDMI_BMP_PATH "/tmp/hdmi_output.bmp"
#define HDMI_BMP_TMP  "/tmp/hdmi_output.bmp.tmp"
#define MCP3208_DEV   "/dev/spidev0.1"

typedef struct {
    uint32_t off_r;
    uint32_t off_g;
    uint32_t off_b;
    int32_t  rot_deg;
    int32_t  distort_k1;
    int32_t  keystone;
    int32_t  sharpness;
    uint32_t mosaic;
} FilterParams;

static volatile bool g_running = true;

static void handle_sig(int sig) {
    (void)sig;
    g_running = false;
}

static inline uint32_t mmio_read(volatile uint32_t *base, uint32_t offset) {
    return base[offset / 4u];
}

static inline void mmio_write(volatile uint32_t *base, uint32_t offset, uint32_t value) {
    base[offset / 4u] = value;
}

/* Quarter-wave Q1.10 sine table matching vfpga_top.v bit-for-bit */
static const int32_t k_sin_q1[91] = {
    0, 18, 36, 54, 71, 89, 107, 125, 143, 160, 178, 195, 213, 230, 248, 265,
    282, 299, 316, 333, 350, 367, 384, 400, 416, 433, 449, 465, 481, 496, 512, 527,
    543, 558, 573, 587, 602, 616, 630, 644, 658, 672, 685, 698, 711, 724, 737, 749,
    761, 773, 784, 796, 807, 818, 828, 839, 849, 859, 868, 878, 887, 896, 904, 912,
    920, 928, 935, 943, 949, 956, 962, 968, 974, 979, 984, 989, 994, 998, 1002, 1005,
    1008, 1011, 1014, 1016, 1018, 1020, 1022, 1023, 1023, 1024, 1024
};

static int32_t sin_q10(int32_t deg) {
    while (deg < 0) deg += 360;
    while (deg >= 360) deg -= 360;
    if (deg <= 90)  return k_sin_q1[deg];
    if (deg <= 180) return k_sin_q1[180 - deg];
    if (deg <= 270) return -k_sin_q1[deg - 180];
    return -k_sin_q1[360 - deg];
}

static int32_t cos_q10(int32_t deg) {
    return sin_q10(deg + 90);
}

static inline uint32_t expected_rgb_filter(uint32_t xrgb, uint32_t off_r, uint32_t off_g, uint32_t off_b) {
    uint32_t a = xrgb & 0xFF000000u;
    uint32_t r = (xrgb >> 16) & 0xFFu;
    uint32_t g = (xrgb >> 8) & 0xFFu;
    uint32_t b = xrgb & 0xFFu;
    r = (r + off_r > 255u) ? 255u : (r + off_r);
    g = (g + off_g > 255u) ? 255u : (g + off_g);
    b = (b + off_b > 255u) ? 255u : (b + off_b);
    return a | (r << 16) | (g << 8) | b;
}

static uint8_t sharp_ch(uint8_t c, uint8_t l, uint8_t r, uint8_t u, uint8_t d, int32_t gain) {
    int32_t avg4 = ((int32_t)l + (int32_t)r + (int32_t)u + (int32_t)d) >> 2;
    int32_t diff = (int32_t)c - avg4;
    int32_t out_v = (int32_t)c + ((gain * diff) >> 4);
    if (out_v < 0) return 0u;
    if (out_v > 255) return 255u;
    return (uint8_t)out_v;
}

static inline uint32_t expected_warped_pixel(const volatile uint32_t *src, int x, int y, const FilterParams *p) {
    uint32_t base_px;
    if (p->rot_deg == 0 && p->distort_k1 == 0 && p->keystone == 0 &&
        p->sharpness == 0 && p->mosaic == 0u) {
        base_px = src[y * IMG_W + x];
    } else {
        int32_t dx0 = x - 32;
        int32_t dy0 = y - 32;
        int32_t ks_scale = 1024 + ((p->keystone * dy0) >> 2);
        int32_t dx1 = (dx0 * ks_scale) >> 10;
        int32_t dy1 = dy0;

        int32_t c_q = cos_q10(p->rot_deg);
        int32_t s_q = sin_q10(p->rot_deg);
        int32_t dx2 = (dx1 * c_q + dy1 * s_q) >> 10;
        int32_t dy2 = (-dx1 * s_q + dy1 * c_q) >> 10;

        int32_t r2 = dx2 * dx2 + dy2 * dy2;
        int32_t d_scale = 1024 + ((p->distort_k1 * r2) >> 8);
        int32_t src_u = 32 + ((dx2 * d_scale) >> 10);
        int32_t src_v = 32 + ((dy2 * d_scale) >> 10);

        if (src_u >= 0 && src_u < IMG_W && src_v >= 0 && src_v < IMG_H) {
            uint32_t m_mask = (p->mosaic == 0u) ? 0x3Fu :
                              (p->mosaic == 1u) ? 0x3Eu :
                              (p->mosaic == 2u) ? 0x3Cu :
                              (p->mosaic == 3u) ? 0x38u : 0x30u;
            int mu = (int)((uint32_t)src_u & m_mask);
            int mv = (int)((uint32_t)src_v & m_mask);
            base_px = src[mv * IMG_W + mu];
            if (p->sharpness != 0) {
                int nu_l = (mu == 0) ? 0 : (mu - 1);
                int nu_r = (mu == 63) ? 63 : (mu + 1);
                int nv_u = (mv == 0) ? 0 : (mv - 1);
                int nv_d = (mv == 63) ? 63 : (mv + 1);
                uint32_t px_l = src[mv * IMG_W + nu_l];
                uint32_t px_r = src[mv * IMG_W + nu_r];
                uint32_t px_u = src[nv_u * IMG_W + mu];
                uint32_t px_d = src[nv_d * IMG_W + mu];
                uint8_t rr = sharp_ch((uint8_t)((base_px >> 16) & 0xFFu), (uint8_t)((px_l >> 16) & 0xFFu),
                                      (uint8_t)((px_r >> 16) & 0xFFu), (uint8_t)((px_u >> 16) & 0xFFu),
                                      (uint8_t)((px_d >> 16) & 0xFFu), p->sharpness);
                uint8_t gg = sharp_ch((uint8_t)((base_px >> 8) & 0xFFu), (uint8_t)((px_l >> 8) & 0xFFu),
                                      (uint8_t)((px_r >> 8) & 0xFFu), (uint8_t)((px_u >> 8) & 0xFFu),
                                      (uint8_t)((px_d >> 8) & 0xFFu), p->sharpness);
                uint8_t bb = sharp_ch((uint8_t)(base_px & 0xFFu), (uint8_t)(px_l & 0xFFu),
                                      (uint8_t)(px_r & 0xFFu), (uint8_t)(px_u & 0xFFu),
                                      (uint8_t)(px_d & 0xFFu), p->sharpness);
                base_px = (base_px & 0xFF000000u) | ((uint32_t)rr << 16) | ((uint32_t)gg << 8) | bb;
            }
        } else {
            base_px = OOB_PIXEL;
        }
    }
    return expected_rgb_filter(base_px, p->off_r, p->off_g, p->off_b);
}

static void read_filter_params(volatile uint32_t *filter, FilterParams *p) {
    p->off_r      = mmio_read(filter, FILTER_OFF_R) & 0xFFu;
    p->off_g      = mmio_read(filter, FILTER_OFF_G) & 0xFFu;
    p->off_b      = mmio_read(filter, FILTER_OFF_B) & 0xFFu;
    p->rot_deg    = (int32_t)mmio_read(filter, FILTER_ROT_DEG);
    p->distort_k1 = (int32_t)mmio_read(filter, FILTER_DISTORT_K1);
    p->keystone   = (int32_t)mmio_read(filter, FILTER_KEYSTONE);
    p->sharpness  = (int32_t)mmio_read(filter, FILTER_SHARPNESS);
    p->mosaic     = mmio_read(filter, FILTER_MOSAIC) & 0x7u;
}

static void write_filter_params(volatile uint32_t *filter, const FilterParams *p) {
    mmio_write(filter, FILTER_OFF_R, p->off_r > 255u ? 255u : p->off_r);
    mmio_write(filter, FILTER_OFF_G, p->off_g > 255u ? 255u : p->off_g);
    mmio_write(filter, FILTER_OFF_B, p->off_b > 255u ? 255u : p->off_b);
    mmio_write(filter, FILTER_ROT_DEG, (uint32_t)p->rot_deg);
    mmio_write(filter, FILTER_DISTORT_K1, (uint32_t)p->distort_k1);
    mmio_write(filter, FILTER_KEYSTONE, (uint32_t)p->keystone);
    mmio_write(filter, FILTER_SHARPNESS, (uint32_t)p->sharpness);
    mmio_write(filter, FILTER_MOSAIC, p->mosaic > 4u ? 4u : p->mosaic);
    /* Give the simulator register sync loop a brief beat to latch params into RTL */
    usleep(8000);
}

static bool spi_read_mcp3208(int spi_fd, int ch, uint16_t *out_val) {
    if (spi_fd < 0) return false;
    uint8_t tx[3] = { 0x01u, (uint8_t)(0x80u | ((ch & 0x07) << 4)), 0x00u };
    uint8_t rx[3] = { 0u, 0u, 0u };
    struct spi_ioc_transfer tr;
    memset(&tr, 0, sizeof(tr));
    tr.tx_buf = (unsigned long)tx;
    tr.rx_buf = (unsigned long)rx;
    tr.len = 3u;
    tr.speed_hz = 1000000u;
    tr.bits_per_word = 8u;
    if (ioctl(spi_fd, SPI_IOC_MESSAGE(1), &tr) < 0) {
        return false;
    }
    *out_val = (uint16_t)(((rx[1] & 0x0Fu) << 8) | rx[2]);
    return true;
}

static uint32_t adc_to_offset(uint16_t adc_val) {
    return (uint32_t)((adc_val * 255u) / 4095u);
}

static int32_t adc_to_signed(uint16_t adc_val, int32_t max_abs) {
    int32_t centered = (int32_t)adc_val - 2048;
    return (centered * max_abs) / 2048;
}

static int32_t adc_to_sharpness(uint16_t adc_val) {
    int32_t centered = (int32_t)adc_val - 2048;
    if (centered < 0) return (centered * 16) / 2048;  /* -16..0: smooth blur */
    return (centered * 48) / 2048;                    /* 0..+48: crisp sharpen */
}

static uint32_t adc_to_mosaic(uint16_t adc_val) {
    uint32_t lvl = (uint32_t)((adc_val * 5u) / 4096u);
    return (lvl > 4u) ? 4u : lvl;
}

static void generate_test_image(volatile uint32_t *src_buf) {
    for (int y = 0; y < IMG_H; y++) {
        for (int x = 0; x < IMG_W; x++) {
            uint32_t r = (uint32_t)(x * 2);
            uint32_t g = (uint32_t)(y * 2);
            uint32_t b = (uint32_t)(((x + y) * 3) / 2);

            /* Subtle grid lines make rotation, distortion, and keystone immediately visible */
            if ((x % 16 == 0) || (y % 16 == 0)) {
                r = (r + 48u > 255u) ? 255u : (r + 48u);
                g = (g + 48u > 255u) ? 255u : (g + 48u);
                b = (b + 48u > 255u) ? 255u : (b + 48u);
            }

            /* Crisp checkerboard corners and center circle for clear Before/After visual check */
            int dx = x - (IMG_W / 2);
            int dy = y - (IMG_H / 2);
            if (dx * dx + dy * dy <= 14 * 14) {
                r = 32;
                g = 110;
                b = 175;
            }
            if (dx * dx + dy * dy <= 7 * 7) {
                r = 120;
                g = 150;
                b = 180;
            }
            if ((x >= 4 && x < 14 && y >= 4 && y < 14) ||
                (x >= IMG_W - 14 && x < IMG_W - 4 && y >= IMG_H - 14 && y < IMG_H - 4)) {
                if (((x / 2) + (y / 2)) & 1) {
                    r = 160; g = 160; b = 160;
                } else {
                    r = 20; g = 30; b = 45;
                }
            }
            src_buf[y * IMG_W + x] = (r << 16) | (g << 8) | b;
        }
    }
}

static void write_le16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
}

static void write_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

/* Write a side-by-side 24-bit uncompressed BMP (2x scaled Before | Divider | After) */
static int write_hdmi_bmp(const volatile uint32_t *src_buf, const volatile uint32_t *dst_buf) {
    const int scale = 2;
    const int div_w = 16;
    const int panel_w = IMG_W * scale;
    const int out_w = panel_w * 2 + div_w; /* 272 (272*3=816, multiple of 4) */
    const int out_h = IMG_H * scale;       /* 128 */
    const uint32_t row_bytes = (uint32_t)(out_w * 3);
    const uint32_t pix_bytes = row_bytes * (uint32_t)out_h;
    const uint32_t file_size = 54u + pix_bytes;

    FILE *fp = fopen(HDMI_BMP_TMP, "wb");
    if (!fp) {
        return -1;
    }

    uint8_t hdr[54];
    memset(hdr, 0, sizeof(hdr));
    hdr[0] = 'B';
    hdr[1] = 'M';
    write_le32(&hdr[2], file_size);
    write_le32(&hdr[10], 54u);
    write_le32(&hdr[14], 40u);
    write_le32(&hdr[18], (uint32_t)out_w);
    write_le32(&hdr[22], (uint32_t)out_h);
    write_le16(&hdr[26], 1u);
    write_le16(&hdr[28], 24u);
    write_le32(&hdr[34], pix_bytes);

    if (fwrite(hdr, 1, sizeof(hdr), fp) != sizeof(hdr)) {
        fclose(fp);
        return -1;
    }

    uint8_t row[272 * 3];
    for (int y = out_h - 1; y >= 0; y--) {
        int sy = y / scale;
        for (int x = 0; x < out_w; x++) {
            uint8_t r, g, b;
            if (x < panel_w) {
                uint32_t px = src_buf[sy * IMG_W + (x / scale)];
                r = (uint8_t)((px >> 16) & 0xFFu);
                g = (uint8_t)((px >> 8) & 0xFFu);
                b = (uint8_t)(px & 0xFFu);
            } else if (x < panel_w + div_w) {
                r = 0x1E; g = 0x29; b = 0x3B;
            } else {
                int ax = (x - panel_w - div_w) / scale;
                uint32_t px = dst_buf[sy * IMG_W + ax];
                r = (uint8_t)((px >> 16) & 0xFFu);
                g = (uint8_t)((px >> 8) & 0xFFu);
                b = (uint8_t)(px & 0xFFu);
            }
            row[x * 3 + 0] = b;
            row[x * 3 + 1] = g;
            row[x * 3 + 2] = r;
        }
        if (fwrite(row, 1, row_bytes, fp) != row_bytes) {
            fclose(fp);
            return -1;
        }
    }

    fclose(fp);
    return rename(HDMI_BMP_TMP, HDMI_BMP_PATH);
}

static int axi_dma_soft_reset(volatile uint32_t *dma) {
    mmio_write(dma, MM2S_DMACR, DMACR_RESET);
    for (int i = 0; i < 200; i++) {
        uint32_t mm2s_cr = mmio_read(dma, MM2S_DMACR);
        uint32_t s2mm_cr = mmio_read(dma, S2MM_DMACR);
        uint32_t mm2s_sr = mmio_read(dma, MM2S_DMASR);
        uint32_t s2mm_sr = mmio_read(dma, S2MM_DMASR);
        if (((mm2s_cr | s2mm_cr) & DMACR_RESET) == 0 &&
            (mm2s_sr & DMASR_IDLE) && (s2mm_sr & DMASR_IDLE)) {
            return 0;
        }
        usleep(1000);
    }
    return -1;
}

static int poll_channel_done(volatile uint32_t *dma, uint32_t sr_offset, uint32_t mask, uint32_t *out_sr) {
    for (int i = 0; i < 2000; i++) {
        uint32_t sr = mmio_read(dma, sr_offset);
        if (sr & mask) {
            if (out_sr) *out_sr = sr;
            return 0;
        }
        usleep(1000);
    }
    if (out_sr) *out_sr = mmio_read(dma, sr_offset);
    return -1;
}

static int uio_unmask_irq(int uio_fd) {
    uint32_t unmask = 1u;
    return (write(uio_fd, &unmask, sizeof(unmask)) == (ssize_t)sizeof(unmask)) ? 0 : -1;
}

static bool run_stream_filter_frame(volatile uint32_t *dma,
                                    volatile uint32_t *filter,
                                    volatile uint32_t *src,
                                    volatile uint32_t *dst,
                                    uint32_t *out_mm2s_sr,
                                    uint32_t *out_s2mm_sr,
                                    uint32_t *out_mismatches) {
    FilterParams p;
    read_filter_params(filter, &p);

    if (axi_dma_soft_reset(dma) != 0) {
        return false;
    }

    generate_test_image(src);
    for (uint32_t i = 0; i < IMG_PIXELS; i++) {
        dst[i] = 0x00000000u;
    }

    /* Arm S2MM first (PG021 recommended order) */
    mmio_write(dma, S2MM_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, S2MM_DA, DST_MEM_BASE);
    mmio_write(dma, S2MM_LENGTH, IMG_BYTES);

    /* Kick MM2S */
    mmio_write(dma, MM2S_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, MM2S_SA, SRC_MEM_BASE);
    mmio_write(dma, MM2S_LENGTH, IMG_BYTES);

    uint32_t mm2s_sr = 0, s2mm_sr = 0;
    if (poll_channel_done(dma, MM2S_DMASR, DMASR_IOC_IRQ | DMASR_ERR_MASK, &mm2s_sr) != 0 ||
        poll_channel_done(dma, S2MM_DMASR, DMASR_IOC_IRQ | DMASR_ERR_MASK, &s2mm_sr) != 0) {
        if (out_mm2s_sr) *out_mm2s_sr = mm2s_sr;
        if (out_s2mm_sr) *out_s2mm_sr = s2mm_sr;
        return false;
    }
    mmio_write(dma, MM2S_DMASR, DMASR_IOC_IRQ);
    mmio_write(dma, S2MM_DMASR, DMASR_IOC_IRQ);

    if (out_mm2s_sr) *out_mm2s_sr = mm2s_sr;
    if (out_s2mm_sr) *out_s2mm_sr = s2mm_sr;
    if ((mm2s_sr & DMASR_ERR_MASK) || (s2mm_sr & DMASR_ERR_MASK)) {
        return false;
    }

    uint32_t mismatches = 0;
    for (int y = 0; y < IMG_H; y++) {
        for (int x = 0; x < IMG_W; x++) {
            uint32_t exp = expected_warped_pixel(src, x, y, &p);
            uint32_t got = dst[y * IMG_W + x];
            if (got != exp) {
                if (mismatches < 3) {
                    printf("    [mismatch] (%d,%d) exp=0x%08X got=0x%08X\n", x, y, exp, got);
                }
                mismatches++;
            }
        }
    }
    if (out_mismatches) *out_mismatches = mismatches;
    if (mismatches != 0) {
        return false;
    }
    return (write_hdmi_bmp(src, dst) == 0);
}

/* Test 1: Full 64x64 RGBA/XRGB AXI4-Stream RTL round-trip + HDMI Before/After BMP */
static bool test_stream_roundtrip_and_hdmi(volatile uint32_t *dma,
                                           volatile uint32_t *filter,
                                           volatile uint32_t *src,
                                           volatile uint32_t *dst) {
    FilterParams p;
    read_filter_params(filter, &p);
    printf("\n[Test 1] 64x64 AXI4-Stream RGB Filter (R+%u G+%u B+%u, rot=%d dist=%d ks=%d)...\n",
           p.off_r, p.off_g, p.off_b, p.rot_deg, p.distort_k1, p.keystone);

    uint32_t mm2s_sr = 0, s2mm_sr = 0, mismatches = 0;
    if (!run_stream_filter_frame(dma, filter, src, dst, &mm2s_sr, &s2mm_sr, &mismatches)) {
        printf("  [FAIL] Round-trip failed (MM2S_SR=0x%08X, S2MM_SR=0x%08X, mismatches=%u)\n",
               mm2s_sr, s2mm_sr, mismatches);
        return false;
    }

    printf("  [PASS] %u pixels verified (MM2S_SR=0x%08X, S2MM_SR=0x%08X) -> %s updated\n",
           (uint32_t)IMG_PIXELS, mm2s_sr, s2mm_sr, HDMI_BMP_PATH);
    return true;
}

/* Test 2: Completion IRQ via /dev/uio0 + W1C clear */
static bool test_completion_irq_w1c(volatile uint32_t *dma,
                                    volatile uint32_t *filter,
                                    volatile uint32_t *src,
                                    volatile uint32_t *dst,
                                    int uio_fd) {
    printf("\n[Test 2] AXI4-Stream Completion IRQ (/dev/uio0) & W1C Clear...\n");
    FilterParams orig, stream_p;
    read_filter_params(filter, &orig);
    stream_p = orig;
    stream_p.rot_deg = 0; stream_p.distort_k1 = 0; stream_p.keystone = 0;
    stream_p.sharpness = 0; stream_p.mosaic = 0u;
    write_filter_params(filter, &stream_p);

    if (axi_dma_soft_reset(dma) != 0) {
        printf("  [FAIL] Soft reset timeout\n");
        write_filter_params(filter, &orig);
        return false;
    }

    const uint32_t n_words = 128u;
    const uint32_t n_bytes = n_words * 4u;
    for (uint32_t i = 0; i < n_words; i++) {
        src[i] = ((i * 2u) << 16) | ((i & 0x7Fu) << 8) | (0x20u + (i & 0x3Fu));
        dst[i] = 0u;
    }

    if (uio_fd >= 0) {
        (void)uio_unmask_irq(uio_fd);
    }

    mmio_write(dma, S2MM_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, S2MM_DA, DST_MEM_BASE);
    mmio_write(dma, S2MM_LENGTH, n_bytes);

    mmio_write(dma, MM2S_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, MM2S_SA, SRC_MEM_BASE);
    mmio_write(dma, MM2S_LENGTH, n_bytes);

    uint32_t irq_count = 0;
    if (uio_fd >= 0) {
        struct pollfd pfd = { .fd = uio_fd, .events = POLLIN, .revents = 0 };
        int rc = poll(&pfd, 1, 1000);
        if (rc <= 0 || !(pfd.revents & POLLIN)) {
            printf("  [FAIL] poll(/dev/uio0) timeout or error (rc=%d)\n", rc);
            write_filter_params(filter, &orig);
            return false;
        }
        if (read(uio_fd, &irq_count, sizeof(irq_count)) != (ssize_t)sizeof(irq_count) || irq_count == 0) {
            printf("  [FAIL] Invalid UIO IRQ count (%u)\n", irq_count);
            write_filter_params(filter, &orig);
            return false;
        }
    }

    uint32_t mm2s_sr = 0, s2mm_sr = 0;
    if (poll_channel_done(dma, MM2S_DMASR, DMASR_IOC_IRQ | DMASR_ERR_MASK, &mm2s_sr) != 0 ||
        poll_channel_done(dma, S2MM_DMASR, DMASR_IOC_IRQ | DMASR_ERR_MASK, &s2mm_sr) != 0) {
        printf("  [FAIL] Timeout waiting for DMA completion\n");
        write_filter_params(filter, &orig);
        return false;
    }
    if (!(mm2s_sr & DMASR_IOC_IRQ) || !(s2mm_sr & DMASR_IOC_IRQ)) {
        printf("  [FAIL] Missing IOC_Irq (MM2S_SR=0x%08X, S2MM_SR=0x%08X)\n", mm2s_sr, s2mm_sr);
        write_filter_params(filter, &orig);
        return false;
    }

    bool ok = true;
    for (uint32_t i = 0; i < n_words; i++) {
        uint32_t exp = expected_rgb_filter(src[i], stream_p.off_r, stream_p.off_g, stream_p.off_b);
        if (dst[i] != exp) {
            printf("  [FAIL] Word[%u] mismatch: exp=0x%08X got=0x%08X\n", i, exp, dst[i]);
            ok = false;
            break;
        }
    }

    /* W1C clear IOC_Irq on both channels */
    mmio_write(dma, MM2S_DMASR, DMASR_IOC_IRQ);
    mmio_write(dma, S2MM_DMASR, DMASR_IOC_IRQ);
    usleep(5000);

    uint32_t mm2s_after = mmio_read(dma, MM2S_DMASR);
    uint32_t s2mm_after = mmio_read(dma, S2MM_DMASR);
    if ((mm2s_after & DMASR_IRQ_MASK) != 0 || (s2mm_after & DMASR_IRQ_MASK) != 0) {
        printf("  [FAIL] W1C did not clear IOC_Irq (MM2S_SR=0x%08X, S2MM_SR=0x%08X)\n",
               mm2s_after, s2mm_after);
        ok = false;
    }

    write_filter_params(filter, &orig);
    if (ok) {
        printf("  [PASS] Completion IRQ received (count=%u), data verified, W1C cleared\n", irq_count);
    }
    return ok;
}

/* Test 3: Backpressure resilience & partial-buffer boundary preservation */
static bool test_backpressure_and_boundary(volatile uint32_t *dma,
                                           volatile uint32_t *filter,
                                           volatile uint32_t *src,
                                           volatile uint32_t *dst) {
    printf("\n[Test 3] RTL Backpressure Resilience (1/4-cycle stall) & Partial Boundary...\n");
    FilterParams orig, stream_p;
    read_filter_params(filter, &orig);
    stream_p = orig;
    stream_p.rot_deg = 0; stream_p.distort_k1 = 0; stream_p.keystone = 0;
    stream_p.sharpness = 0; stream_p.mosaic = 0u;
    write_filter_params(filter, &stream_p);

    if (axi_dma_soft_reset(dma) != 0) {
        printf("  [FAIL] Soft reset timeout\n");
        write_filter_params(filter, &orig);
        return false;
    }

    const uint32_t xfer_words = 256u;
    const uint32_t xfer_bytes = xfer_words * 4u;
    const uint32_t sentinel = 0x00A55A3Cu;

    for (uint32_t i = 0; i < xfer_words + 32u; i++) {
        src[i] = ((i * 5u & 0xFFu) << 16) | ((i * 3u & 0xFFu) << 8) | (i & 0xFFu);
        dst[i] = sentinel;
    }

    mmio_write(dma, S2MM_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, S2MM_DA, DST_MEM_BASE);
    mmio_write(dma, S2MM_LENGTH, xfer_bytes);

    mmio_write(dma, MM2S_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, MM2S_SA, SRC_MEM_BASE);
    mmio_write(dma, MM2S_LENGTH, xfer_bytes);

    uint32_t mm2s_sr = 0, s2mm_sr = 0;
    if (poll_channel_done(dma, MM2S_DMASR, DMASR_IOC_IRQ | DMASR_ERR_MASK, &mm2s_sr) != 0 ||
        poll_channel_done(dma, S2MM_DMASR, DMASR_IOC_IRQ | DMASR_ERR_MASK, &s2mm_sr) != 0) {
        printf("  [FAIL] Timeout during backpressured transfer\n");
        write_filter_params(filter, &orig);
        return false;
    }
    mmio_write(dma, MM2S_DMASR, DMASR_IOC_IRQ);
    mmio_write(dma, S2MM_DMASR, DMASR_IOC_IRQ);

    bool ok = true;
    for (uint32_t i = 0; i < xfer_words; i++) {
        uint32_t exp = expected_rgb_filter(src[i], stream_p.off_r, stream_p.off_g, stream_p.off_b);
        if (dst[i] != exp) {
            printf("  [FAIL] Dropped/corrupted word[%u]: exp=0x%08X got=0x%08X\n", i, exp, dst[i]);
            ok = false;
            break;
        }
    }
    for (uint32_t i = xfer_words; ok && i < xfer_words + 32u; i++) {
        if (dst[i] != sentinel) {
            printf("  [FAIL] Residual sentinel overwritten at word[%u]: got=0x%08X\n", i, dst[i]);
            ok = false;
            break;
        }
    }

    write_filter_params(filter, &orig);
    if (ok) {
        printf("  [PASS] %u words transferred cleanly under RTL backpressure; guard words preserved\n",
               xfer_words);
    }
    return ok;
}

/* Test 4: Decode Error (DMADecErr) and Alignment Error (DMAIntErr) */
static bool test_error_handling(volatile uint32_t *dma, volatile uint32_t *dst) {
    printf("\n[Test 4] Error Handling (DMADecErr & DMAIntErr)...\n");

    if (axi_dma_soft_reset(dma) != 0) {
        printf("  [FAIL] Soft reset timeout before 4a\n");
        return false;
    }
    dst[0] = 0x00112233u;
    mmio_write(dma, MM2S_DMACR, DMACR_RS);
    mmio_write(dma, MM2S_SA, 0xDEADC000u);
    mmio_write(dma, MM2S_LENGTH, 256u);

    uint32_t sr = 0;
    if (poll_channel_done(dma, MM2S_DMASR, DMASR_ERR_MASK, &sr) != 0 || !(sr & DMASR_DEC_ERR)) {
        printf("  [FAIL] Expected MM2S DMADecErr (bit 6), got MM2S_SR=0x%08X\n", sr);
        return false;
    }
    if (dst[0] != 0x00112233u) {
        printf("  [FAIL] Destination modified on DMADecErr\n");
        return false;
    }

    if (axi_dma_soft_reset(dma) != 0) {
        printf("  [FAIL] Soft reset timeout before 4b\n");
        return false;
    }
    mmio_write(dma, S2MM_DMACR, DMACR_RS);
    mmio_write(dma, S2MM_DA, DST_MEM_BASE + 2u);
    mmio_write(dma, S2MM_LENGTH, 64u);

    sr = 0;
    if (poll_channel_done(dma, S2MM_DMASR, DMASR_ERR_MASK, &sr) != 0 || !(sr & DMASR_INT_ERR)) {
        printf("  [FAIL] Expected S2MM DMAIntErr (bit 4), got S2MM_SR=0x%08X\n", sr);
        return false;
    }

    printf("  [PASS] DMADecErr (0x%08X) and DMAIntErr (0x%08X) verified\n",
           DMASR_DEC_ERR, sr);
    return true;
}

/* Test 5: 2-phase BRAM Geometric Warp (Rotation + Radial Distortion + Keystone) */
static bool test_geometric_warp_rtl(volatile uint32_t *dma,
                                    volatile uint32_t *filter,
                                    volatile uint32_t *src,
                                    volatile uint32_t *dst) {
    printf("\n[Test 5] RTL Geometric Warp (rot=+25 deg, distort=+48, keystone=+40)...\n");
    FilterParams orig, wp;
    read_filter_params(filter, &orig);
    wp.off_r = 40u;
    wp.off_g = 20u;
    wp.off_b = 10u;
    wp.rot_deg = 25;
    wp.distort_k1 = 48;
    wp.keystone = 40;
    wp.sharpness = 0;
    wp.mosaic = 0u;
    write_filter_params(filter, &wp);

    uint32_t mm2s_sr = 0, s2mm_sr = 0, mismatches = 0;
    bool ok = run_stream_filter_frame(dma, filter, src, dst, &mm2s_sr, &s2mm_sr, &mismatches);
    write_filter_params(filter, &orig);
    if (!ok) {
        printf("  [FAIL] Geometric warp mismatch (MM2S_SR=0x%08X, S2MM_SR=0x%08X, mismatches=%u)\n",
               mm2s_sr, s2mm_sr, mismatches);
        return false;
    }

    printf("  [PASS] %u warped pixels matched RTL bit-for-bit -> %s updated\n",
           (uint32_t)IMG_PIXELS, HDMI_BMP_PATH);
    return true;
}

/* Test 6: RTL Sharpness (4-neighbor Laplacian) + Mosaic Filter */
static bool test_sharpness_and_mosaic_rtl(volatile uint32_t *dma,
                                          volatile uint32_t *filter,
                                          volatile uint32_t *src,
                                          volatile uint32_t *dst) {
    printf("\n[Test 6] RTL Sharpness (+32) & Mosaic (4x4 block) Filter...\n");
    FilterParams orig, fp;
    read_filter_params(filter, &orig);
    fp = orig;
    fp.off_r = 24u;
    fp.off_g = 12u;
    fp.off_b = 6u;
    fp.rot_deg = 0;
    fp.distort_k1 = 0;
    fp.keystone = 0;
    fp.sharpness = 32;
    fp.mosaic = 2u;
    write_filter_params(filter, &fp);

    uint32_t mm2s_sr = 0, s2mm_sr = 0, mismatches = 0;
    bool ok = run_stream_filter_frame(dma, filter, src, dst, &mm2s_sr, &s2mm_sr, &mismatches);
    write_filter_params(filter, &orig);
    if (!ok) {
        printf("  [FAIL] Sharpness/Mosaic mismatch (MM2S_SR=0x%08X, S2MM_SR=0x%08X, mismatches=%u)\n",
               mm2s_sr, s2mm_sr, mismatches);
        return false;
    }

    printf("  [PASS] %u sharpened/mosaiced pixels matched RTL bit-for-bit -> %s updated\n",
           (uint32_t)IMG_PIXELS, HDMI_BMP_PATH);
    return true;
}

static int setup_uart_console(void) {
    int fd = open("/dev/ttyPS0", O_RDWR | O_NOCTTY);
    if (fd < 0) return -1;

    struct termios tio;
    if (tcgetattr(fd, &tio) == 0) {
        cfmakeraw(&tio);
        tio.c_oflag |= OPOST | ONLCR;
        tio.c_lflag &= ~(ECHO | ECHONL | ICANON | ISIG);
        tcsetattr(fd, TCSANOW, &tio);
    }
    tcflush(fd, TCIOFLUSH);
    dup2(fd, STDOUT_FILENO);
    dup2(fd, STDERR_FILENO);
    setvbuf(stdout, NULL, _IONBF, 0);
    return fd;
}

static void *map_region(int fd, off_t phys_addr, size_t size) {
    void *ptr = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, phys_addr);
    return (ptr == MAP_FAILED) ? NULL : ptr;
}

int main(int argc, char **argv) {
    bool batch_mode = false;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--batch") == 0) {
            batch_mode = true;
        }
    }

    signal(SIGINT, handle_sig);
    signal(SIGTERM, handle_sig);

    int uart_fd = -1;
    if (!batch_mode) {
        uart_fd = setup_uart_console();
    }

    int mem_fd = open("/dev/mem", O_RDWR | O_SYNC);
    if (mem_fd < 0) {
        perror("open(/dev/mem)");
        return 1;
    }

    volatile uint32_t *src = (volatile uint32_t *)map_region(mem_fd, SRC_MEM_BASE, SRC_MEM_SIZE);
    volatile uint32_t *gpio = (volatile uint32_t *)map_region(mem_fd, GPIO_BASE, GPIO_SIZE);
    volatile uint32_t *dma = (volatile uint32_t *)map_region(mem_fd, DMA_BASE, DMA_SIZE);
    volatile uint32_t *filter = (volatile uint32_t *)map_region(mem_fd, FILTER_BASE, FILTER_SIZE);
    volatile uint32_t *dst = (volatile uint32_t *)map_region(mem_fd, DST_MEM_BASE, DST_MEM_SIZE);
    if (!src || !gpio || !dma || !filter || !dst) {
        fprintf(stderr, "Failed to mmap virtual FPGA regions\n");
        close(mem_fd);
        return 1;
    }

    int uio_fd = open("/dev/uio0", O_RDWR);

    /* Configure Xilinx XPS GPIO TRI register (offset 0x04) to 0xFFFFFFFF (all pins as inputs) */
    mmio_write(gpio, 0x04u, 0xFFFFFFFFu);

    FilterParams init_p = { DEFAULT_OFF_R, DEFAULT_OFF_G, DEFAULT_OFF_B, 0, 0, 0, 0, 0u };
    write_filter_params(filter, &init_p);

    printf("============================================================\n");
    printf("  20c_axi_dma_stream: AXI DMA + Verilator AXI4-Stream IP\n");
    printf("  RGB + Rotation + Distortion + Keystone + Sharp + Mosaic\n");
    printf("============================================================\n");

    int exit_code = 0;
    if (batch_mode) {
        bool ok = true;
        ok &= test_stream_roundtrip_and_hdmi(dma, filter, src, dst);
        ok &= test_completion_irq_w1c(dma, filter, src, dst, uio_fd);
        ok &= test_backpressure_and_boundary(dma, filter, src, dst);
        ok &= test_error_handling(dma, dst);
        ok &= test_geometric_warp_rtl(dma, filter, src, dst);
        ok &= test_sharpness_and_mosaic_rtl(dma, filter, src, dst);
        printf("\nSummary: %s\n", ok ? "ALL TESTS PASSED" : "ONE OR MORE TESTS FAILED");
        exit_code = ok ? 0 : 1;
    } else {
        /* Populate HDMI Before/After output immediately on lab startup */
        (void)test_stream_roundtrip_and_hdmi(dma, filter, src, dst);

        int spi_fd = open(MCP3208_DEV, O_RDWR);
        uint16_t last_adc[8] = { 0 };
        bool adc_init = false;
        if (spi_fd >= 0) {
            bool all_ok = true;
            for (int ch = 0; ch < 8; ch++) {
                all_ok &= spi_read_mcp3208(spi_fd, ch, &last_adc[ch]);
            }
            adc_init = all_ok;
        }

        printf("\nInteractive Lab Ready (all 8 MCP3208 sliders active):\n");
        printf("  CH0..2 : R / G / B offset (0..255)\n");
        printf("  CH3    : Rotation (-180..+180 deg, 1.65V = 0)\n");
        printf("  CH4    : Radial Distortion (-128..+127, 1.65V = 0)\n");
        printf("  CH5    : Keystone Trapezoid (-128..+127, 1.65V = 0)\n");
        printf("  CH6    : Sharpness / Blur (-16..+48, 1.65V = 0)\n");
        printf("  CH7    : Mosaic Block (0=off .. 4=16x16)\n");
        printf("  GPIO 0..5 : Re-run Test 1..6\n");

        uint32_t prev_gpio = mmio_read(gpio, 0x00u);
        while (g_running) {
            uint32_t cur = mmio_read(gpio, 0x00u);
            uint32_t rising = cur & ~prev_gpio;
            prev_gpio = cur;

            if (rising & (1u << 0)) (void)test_stream_roundtrip_and_hdmi(dma, filter, src, dst);
            if (rising & (1u << 1)) (void)test_completion_irq_w1c(dma, filter, src, dst, uio_fd);
            if (rising & (1u << 2)) (void)test_backpressure_and_boundary(dma, filter, src, dst);
            if (rising & (1u << 3)) (void)test_error_handling(dma, dst);
            if (rising & (1u << 4)) (void)test_geometric_warp_rtl(dma, filter, src, dst);
            if (rising & (1u << 5)) (void)test_sharpness_and_mosaic_rtl(dma, filter, src, dst);

            /* Poll MCP3208 CH0..CH7 for real-time RGB + Warp + Sharpness + Mosaic update */
            if (spi_fd >= 0 && adc_init) {
                uint16_t cur_adc[8];
                bool changed = false;
                for (int ch = 0; ch < 8; ch++) {
                    cur_adc[ch] = last_adc[ch];
                    if (spi_read_mcp3208(spi_fd, ch, &cur_adc[ch]) && cur_adc[ch] != last_adc[ch]) {
                        changed = true;
                    }
                }
                if (changed) {
                    for (int ch = 0; ch < 8; ch++) last_adc[ch] = cur_adc[ch];
                    FilterParams wp = {
                        adc_to_offset(cur_adc[0]),
                        adc_to_offset(cur_adc[1]),
                        adc_to_offset(cur_adc[2]),
                        adc_to_signed(cur_adc[3], 180),
                        adc_to_signed(cur_adc[4], 127),
                        adc_to_signed(cur_adc[5], 127),
                        adc_to_sharpness(cur_adc[6]),
                        adc_to_mosaic(cur_adc[7])
                    };
                    write_filter_params(filter, &wp);
                    uint32_t mm2s_sr = 0, s2mm_sr = 0, mismatches = 0;
                    if (run_stream_filter_frame(dma, filter, src, dst, &mm2s_sr, &s2mm_sr, &mismatches)) {
                        printf("[RTL Update] R+%u G+%u B+%u rot=%d dist=%d ks=%d sh=%d mos=%u (HDMI updated)\n",
                               wp.off_r, wp.off_g, wp.off_b, wp.rot_deg, wp.distort_k1, wp.keystone,
                               wp.sharpness, wp.mosaic);
                    } else {
                        printf("[RTL Update] FAIL (mismatches=%u)\n", mismatches);
                    }
                }
            }

            usleep(50000);
        }
        if (spi_fd >= 0) close(spi_fd);
    }

    if (uio_fd >= 0) close(uio_fd);
    munmap((void *)src, SRC_MEM_SIZE);
    munmap((void *)gpio, GPIO_SIZE);
    munmap((void *)dma, DMA_SIZE);
    munmap((void *)filter, FILTER_SIZE);
    munmap((void *)dst, DST_MEM_SIZE);
    close(mem_fd);
    if (uart_fd >= 0) close(uart_fd);
    return exit_code;
}
