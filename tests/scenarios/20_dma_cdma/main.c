/**
 * @file main.c
 * @intent:responsibility Aコア Linux から Xilinx AXI CDMA（PG034 Simple モード）をハードウェア経由で制御し、メモリ間転送・エラー検知・完了 IRQ を検証する。
 * @intent:rationale      FW 側の memcpy や CDMASR 直接書換えを排し、CDMACR/SA/DA/BTT のレジスタ操作のみで実機透過な DMA 動作（通常転送・デコードエラー・部分転送・アライメントエラー・完了割り込み）をテストする。
 * @intent:pre-condition  AXI CDMA デバイスノード（xlnx,axi-cdma）および src_mem / dst_mem 領域が DTS に定義されていること。
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/mman.h>
#include <stdint.h>
#include <termios.h>
#include <poll.h>
#include "vfpga_device_config.h"

/* AXI CDMA Register Offsets (Xilinx PG034) */
#define CDMA_CR_OFFSET   0x00  /* Control Register */
#define CDMA_SR_OFFSET   0x04  /* Status Register */
#define CDMA_SA_OFFSET   0x18  /* Source Address */
#define CDMA_DA_OFFSET   0x20  /* Destination Address */
#define CDMA_BTT_OFFSET  0x28  /* Bytes To Transfer (Trigger Register) */

/* CDMACR Bit Masks (PG034) */
#define CDMACR_RESET       (1u << 2)   /* Soft Reset (self-clearing) */
#define CDMACR_IOC_IRQ_EN  (1u << 12)  /* Interrupt on Complete Enable */
#define CDMACR_ERR_IRQ_EN  (1u << 14)  /* Interrupt on Error Enable */

/* CDMASR Bit Masks (PG034) */
#define CDMASR_IDLE        (1u << 1)   /* RO: Idle */
#define CDMASR_DMAINT_ERR  (1u << 4)   /* RO: DMA Internal Error (e.g. unaligned transfer) */
#define CDMASR_DMASLV_ERR  (1u << 5)   /* RO: DMA Slave Error */
#define CDMASR_DMADEC_ERR  (1u << 6)   /* RO: DMA Decode Error (unmapped/invalid address) */
#define CDMASR_IOC_IRQ     (1u << 12)  /* W1C: Interrupt on Complete */
#define CDMASR_ERR_IRQ     (1u << 14)  /* W1C: Interrupt on Error */
#define CDMASR_ERR_MASK    (CDMASR_DMAINT_ERR | CDMASR_DMASLV_ERR | CDMASR_DMADEC_ERR)

/* Physical Address Constants defined in DTS */
#define CDMA_BASE_ADDR     0x40002000u
#define GPIO_BASE_ADDR     0x40001000u
#define SRC_MEM_ADDR       0x40000000u
#define DST_MEM_ADDR       0x40003000u
#define UNMAPPED_MEM_ADDR  0xDEADC000u

/*
 * @intent:rationale 実機 AXI CDMA の Soft Reset（CDMACR bit 2）を実行し、HW がリセット完了（bit 2 クリア・CDMASR.Idle=1）するまで待機する。
 */
static int cdma_soft_reset(volatile uint32_t *cdma) {
    cdma[CDMA_CR_OFFSET / 4] = CDMACR_RESET;
    for (int i = 0; i < 200; i++) {
        uint32_t cr = cdma[CDMA_CR_OFFSET / 4];
        uint32_t sr = cdma[CDMA_SR_OFFSET / 4];
        if ((cr & CDMACR_RESET) == 0 && (sr & CDMASR_IDLE) != 0) {
            return 0;
        }
        usleep(1000);
    }
    return -1;
}

/*
 * @intent:rationale Simple-mode DMA を BTT 書込みで起動し、HW による転送完了・ステータス更新まで待機する。
 *                   FW 側では memcpy も CDMASR のステータス直書きも行わない。
 */
static uint32_t cdma_kick_and_poll(volatile uint32_t *cdma, uint32_t sa, uint32_t da, uint32_t btt, uint32_t cr_flags) {
    if (cdma_soft_reset(cdma) != 0) {
        fprintf(stderr, "[REPORT] FAIL: CDMA soft reset timed out\r\n");
        return 0xFFFFFFFFu;
    }
    cdma[CDMA_CR_OFFSET / 4] = cr_flags;
    cdma[CDMA_SA_OFFSET / 4] = sa;
    cdma[CDMA_DA_OFFSET / 4] = da;
    cdma[CDMA_BTT_OFFSET / 4] = btt; /* Trigger C++ functional DMA model */

    /* Wait for simulator loop to observe BTT and update CDMASR / buffers */
    for (int i = 0; i < 50; i++) {
        usleep(2000);
        uint32_t sr = cdma[CDMA_SR_OFFSET / 4];
        if (sr & CDMASR_ERR_MASK) {
            return sr;
        }
        if ((sr & CDMASR_IDLE) && i >= 2) {
            return sr;
        }
    }
    return cdma[CDMA_SR_OFFSET / 4];
}

static void print_help_menu(void) {
    printf("\r\n");
    printf("======================================================================\r\n");
    printf(" [F-BB AXI CDMA Interactive Lab Mode (PG034 Simple-Mode)]\r\n");
    printf("======================================================================\r\n");
    printf(" Test Triggers (Toggle GPIO Pins on Dashboard GpioPanel):\r\n");
    printf("   - Pin 0 (HIGH): Test 1 - Normal Functional DMA Transfer (1024 B)\r\n");
    printf("   - Pin 1 (HIGH): Test 2 - Decode Error (Unmapped SA -> DMADecErr)\r\n");
    printf("   - Pin 2 (HIGH): Test 3 - Partial Transfer (256 B into 1024 B Buffer)\r\n");
    printf("   - Pin 3 (HIGH): Test 4 - Alignment Error (SA/DA Unaligned -> DMAIntErr)\r\n");
    printf("   - Pin 4 (HIGH): Test 5 - Functional DMA + Completion IRQ & W1C (512 B)\r\n");
    printf("   - Pin 5 (HIGH): Test 6 - Decode Error + Err_Irq & W1C\r\n");
    printf("======================================================================\r\n\r\n");
    fflush(stdout);
}

/* Test 1: Normal Simple-Mode HW Transfer (no FW memcpy) */
static int test_normal_transfer(volatile uint32_t *cdma, uint32_t *src_mem, uint32_t *dst_mem) {
    for (int i = 0; i < 256; i++) {
        src_mem[i] = 0xDEADBEEFu + (uint32_t)i;
        dst_mem[i] = 0x0u;
    }

    uint32_t sr = cdma_kick_and_poll(cdma, SRC_MEM_ADDR, DST_MEM_ADDR, 1024, 0);
    uint32_t cr = cdma[CDMA_CR_OFFSET / 4];
    uint32_t sa = cdma[CDMA_SA_OFFSET / 4];
    uint32_t da = cdma[CDMA_DA_OFFSET / 4];
    uint32_t btt = cdma[CDMA_BTT_OFFSET / 4];

    int pass = (sr != 0xFFFFFFFFu) && (sr & CDMASR_IDLE) && !(sr & CDMASR_ERR_MASK) && (memcmp(src_mem, dst_mem, 1024) == 0);

    printf("----------------------------------------------------------------------\r\n");
    printf("[REPORT] Test 1: Normal AXI CDMA Hardware Transfer (1024 B)\r\n");
    printf("----------------------------------------------------------------------\r\n");
    printf("  Result:        [%s]\r\n", pass ? "PASS" : "FAIL");
    printf("  Registers:\r\n");
    printf("    CDMACR:      0x%08X\r\n", cr);
    printf("    CDMASR:      0x%08X (Idle)\r\n", sr);
    printf("    SA:          0x%08X\r\n", sa);
    printf("    DA:          0x%08X\r\n", da);
    printf("    BTT:         0x%08X (%u bytes)\r\n", btt, btt);
    printf("  Memory Map Inspection:\r\n");
    printf("    SRC[0..3]:   0x%08X 0x%08X 0x%08X 0x%08X\r\n", src_mem[0], src_mem[1], src_mem[2], src_mem[3]);
    printf("    DST[0..3]:   0x%08X 0x%08X 0x%08X 0x%08X (%s)\r\n", dst_mem[0], dst_mem[1], dst_mem[2], dst_mem[3], pass ? "Data Matched" : "Mismatch!");
    printf("----------------------------------------------------------------------\r\n\r\n");
    fflush(stdout);

    return pass ? 0 : -1;
}

/* Test 2: Unmapped Address Decode Error (PG034 DMADecErr, bit 6) */
static int test_decode_error(volatile uint32_t *cdma, uint32_t *dst_mem) {
    dst_mem[0] = 0x11223344u;

    uint32_t sr = cdma_kick_and_poll(cdma, UNMAPPED_MEM_ADDR, DST_MEM_ADDR, 256, 0);
    uint32_t cr = cdma[CDMA_CR_OFFSET / 4];
    uint32_t sa = cdma[CDMA_SA_OFFSET / 4];
    uint32_t da = cdma[CDMA_DA_OFFSET / 4];
    uint32_t btt = cdma[CDMA_BTT_OFFSET / 4];

    int pass = (sr != 0xFFFFFFFFu) && ((sr & CDMASR_DMADEC_ERR) != 0) && (dst_mem[0] == 0x11223344u);

    printf("----------------------------------------------------------------------\r\n");
    printf("[REPORT] Test 2: Decode Error (Unmapped SA 0x%08X -> DMADecErr)\r\n", UNMAPPED_MEM_ADDR);
    printf("----------------------------------------------------------------------\r\n");
    printf("  Result:        [%s]\r\n", pass ? "PASS" : "FAIL");
    printf("  Registers:\r\n");
    printf("    CDMACR:      0x%08X\r\n", cr);
    printf("    CDMASR:      0x%08X (DMADecErr - Bit 6 SET)\r\n", sr);
    printf("    SA:          0x%08X (Unmapped)\r\n", sa);
    printf("    DA:          0x%08X\r\n", da);
    printf("    BTT:         0x%08X (%u bytes)\r\n", btt, btt);
    printf("  Memory Map Inspection:\r\n");
    printf("    DST[0]:      0x%08X (Transfer Rejected, Memory Untouched)\r\n", dst_mem[0]);
    printf("----------------------------------------------------------------------\r\n\r\n");
    fflush(stdout);

    return pass ? 0 : -1;
}

/* Test 3: Partial Transfer (Residual Data Retention) */
static int test_partial_transfer(volatile uint32_t *cdma, uint32_t *src_mem, uint32_t *dst_mem) {
    for (int i = 0; i < 256; i++) {
        src_mem[i] = 0xAA55AA55u;
        dst_mem[i] = 0xCCCCCCCCu; /* Pre-fill with previous data */
    }

    uint32_t sr = cdma_kick_and_poll(cdma, SRC_MEM_ADDR, DST_MEM_ADDR, 256, 0);
    uint32_t cr = cdma[CDMA_CR_OFFSET / 4];
    uint32_t sa = cdma[CDMA_SA_OFFSET / 4];
    uint32_t da = cdma[CDMA_DA_OFFSET / 4];
    uint32_t btt = cdma[CDMA_BTT_OFFSET / 4];

    int pass = (sr != 0xFFFFFFFFu) && (sr & CDMASR_IDLE) && !(sr & CDMASR_ERR_MASK) &&
               (dst_mem[0] == 0xAA55AA55u) && (dst_mem[63] == 0xAA55AA55u) &&
               (dst_mem[64] == 0xCCCCCCCCu) && (dst_mem[128] == 0xCCCCCCCCu);

    printf("----------------------------------------------------------------------\r\n");
    printf("[REPORT] Test 3: Partial Transfer (256 B into 1024 B Buffer)\r\n");
    printf("----------------------------------------------------------------------\r\n");
    printf("  Result:        [%s]\r\n", pass ? "PASS" : "FAIL");
    printf("  Registers:\r\n");
    printf("    CDMACR:      0x%08X\r\n", cr);
    printf("    CDMASR:      0x%08X (Idle)\r\n", sr);
    printf("    SA:          0x%08X\r\n", sa);
    printf("    DA:          0x%08X\r\n", da);
    printf("    BTT:         0x%08X (%u bytes)\r\n", btt, btt);
    printf("  Memory Map Inspection:\r\n");
    printf("    DST[0..1]:     0x%08X 0x%08X (Updated 256 B)\r\n", dst_mem[0], dst_mem[1]);
    printf("    DST[128..129]: 0x%08X 0x%08X (Residual Data Preserved)\r\n", dst_mem[128], dst_mem[129]);
    printf("----------------------------------------------------------------------\r\n\r\n");
    fflush(stdout);

    return pass ? 0 : -1;
}

/* Test 4: Unaligned Source & Destination Addresses (PG034 DMAIntErr, bit 4) */
static int test_alignment_error(volatile uint32_t *cdma, uint32_t *dst_mem) {
    dst_mem[0] = 0x55667788u;

    uint32_t sr_sa = cdma_kick_and_poll(cdma, SRC_MEM_ADDR + 3u, DST_MEM_ADDR, 256, 0);
    int sa_ok = (sr_sa != 0xFFFFFFFFu) && ((sr_sa & CDMASR_DMAINT_ERR) != 0) && (dst_mem[0] == 0x55667788u);

    uint32_t sr_da = cdma_kick_and_poll(cdma, SRC_MEM_ADDR, DST_MEM_ADDR + 2u, 256, 0);
    int da_ok = (sr_da != 0xFFFFFFFFu) && ((sr_da & CDMASR_DMAINT_ERR) != 0) && (dst_mem[0] == 0x55667788u);

    int pass = sa_ok && da_ok;

    printf("----------------------------------------------------------------------\r\n");
    printf("[REPORT] Test 4: Alignment Error (Unaligned SA/DA -> DMAIntErr)\r\n");
    printf("----------------------------------------------------------------------\r\n");
    printf("  Result:        [%s]\r\n", pass ? "PASS" : "FAIL");
    printf("  CDMASR (SA+3): 0x%08X | CDMASR (DA+2): 0x%08X (DMAIntErr - Bit 4 SET)\r\n", sr_sa, sr_da);
    printf("  DST[0]:        0x%08X (Transfer Rejected, Memory Untouched)\r\n", dst_mem[0]);
    printf("----------------------------------------------------------------------\r\n\r\n");
    fflush(stdout);

    return pass ? 0 : -1;
}

/* Test 5: Hardware Simple-Mode CDMA (BTT Trigger + Completion IRQ + W1C) */
static int test_hw_cdma_auto_transfer_and_irq(volatile uint32_t *cdma, uint32_t *src_mem, uint32_t *dst_mem) {
    int uio_fd = open("/dev/uio0", O_RDWR);
    if (uio_fd < 0) {
        perror("open /dev/uio0 failed");
        return -1;
    }
    uint32_t unmask = 1;
    if (write(uio_fd, &unmask, sizeof(unmask)) != sizeof(unmask)) {
        perror("uio unmask failed");
        close(uio_fd);
        return -1;
    }

    for (int i = 0; i < 256; i++) {
        src_mem[i] = 0xCAFE0000u + (uint32_t)i;
        dst_mem[i] = 0x0u;
    }

    /* Soft reset, enable IOC_IrqEn (bit 12), set SA/DA, and kick transfer via BTT=512 */
    if (cdma_soft_reset(cdma) != 0) {
        fprintf(stderr, "[REPORT] FAIL: CDMA soft reset timed out in Test 5\r\n");
        close(uio_fd);
        return -1;
    }
    cdma[CDMA_CR_OFFSET / 4] = CDMACR_IOC_IRQ_EN;
    cdma[CDMA_SA_OFFSET / 4] = SRC_MEM_ADDR;
    cdma[CDMA_DA_OFFSET / 4] = DST_MEM_ADDR;
    cdma[CDMA_BTT_OFFSET / 4] = 512;

    struct pollfd pfd = { .fd = uio_fd, .events = POLLIN, .revents = 0 };
    int pret = poll(&pfd, 1, 2000);
    uint32_t irq_cnt = 0;
    if (pret <= 0 || !(pfd.revents & POLLIN) || read(uio_fd, &irq_cnt, sizeof(irq_cnt)) != sizeof(irq_cnt)) {
        fprintf(stderr, "[REPORT] FAIL: Hardware CDMA completion IRQ timed out (pret=%d)\r\n", pret);
        close(uio_fd);
        return -1;
    }

    uint32_t sr = cdma[CDMA_SR_OFFSET / 4];
    int data_ok = (memcmp(src_mem, dst_mem, 512) == 0) && (dst_mem[128] == 0x0u);
    int sr_ok = (sr & CDMASR_IDLE) && (sr & CDMASR_IOC_IRQ);

    /* Verify W1C clear on CDMASR bit 12 (IOC_Irq) */
    cdma[CDMA_SR_OFFSET / 4] = CDMASR_IOC_IRQ;
    usleep(5000);
    uint32_t sr_cleared = cdma[CDMA_SR_OFFSET / 4];
    int w1c_ok = ((sr_cleared & CDMASR_IOC_IRQ) == 0);

    printf("----------------------------------------------------------------------\r\n");
    printf("[REPORT] Test 5: Hardware Auto-DMA (BTT Trigger + Completion IRQ & W1C)\r\n");
    printf("----------------------------------------------------------------------\r\n");
    printf("  Result:        [%s]\r\n", (data_ok && sr_ok && w1c_ok) ? "PASS" : "FAIL");
    printf("  IRQ Count:     %u, SR(before W1C)=0x%08X, SR(after W1C)=0x%08X\r\n", irq_cnt, sr, sr_cleared);
    printf("----------------------------------------------------------------------\r\n\r\n");
    fflush(stdout);

    close(uio_fd);
    return (data_ok && sr_ok && w1c_ok) ? 0 : -1;
}

/* Test 6: Decode Error Interrupt (Err_IrqEn / DMADecErr / Err_Irq W1C) */
static int test_error_irq_and_w1c(volatile uint32_t *cdma, uint32_t *dst_mem) {
    int uio_fd = open("/dev/uio0", O_RDWR);
    if (uio_fd < 0) {
        perror("open /dev/uio0 failed");
        return -1;
    }
    uint32_t unmask = 1;
    if (write(uio_fd, &unmask, sizeof(unmask)) != sizeof(unmask)) {
        perror("uio unmask failed");
        close(uio_fd);
        return -1;
    }

    dst_mem[0] = 0x99887766u;
    if (cdma_soft_reset(cdma) != 0) {
        fprintf(stderr, "[REPORT] FAIL: CDMA soft reset timed out in Test 6\r\n");
        close(uio_fd);
        return -1;
    }
    cdma[CDMA_CR_OFFSET / 4] = CDMACR_ERR_IRQ_EN;
    cdma[CDMA_SA_OFFSET / 4] = UNMAPPED_MEM_ADDR;
    cdma[CDMA_DA_OFFSET / 4] = DST_MEM_ADDR;
    cdma[CDMA_BTT_OFFSET / 4] = 256;

    struct pollfd pfd = { .fd = uio_fd, .events = POLLIN, .revents = 0 };
    int pret = poll(&pfd, 1, 2000);
    uint32_t irq_cnt = 0;
    if (pret <= 0 || !(pfd.revents & POLLIN) || read(uio_fd, &irq_cnt, sizeof(irq_cnt)) != sizeof(irq_cnt)) {
        fprintf(stderr, "[REPORT] FAIL: Hardware CDMA error IRQ timed out (pret=%d)\r\n", pret);
        close(uio_fd);
        return -1;
    }

    uint32_t sr = cdma[CDMA_SR_OFFSET / 4];
    int sr_ok = (sr & CDMASR_DMADEC_ERR) && (sr & CDMASR_ERR_IRQ) && (dst_mem[0] == 0x99887766u);

    cdma[CDMA_SR_OFFSET / 4] = CDMASR_ERR_IRQ;
    usleep(5000);
    uint32_t sr_cleared = cdma[CDMA_SR_OFFSET / 4];
    int w1c_ok = ((sr_cleared & CDMASR_ERR_IRQ) == 0);

    printf("----------------------------------------------------------------------\r\n");
    printf("[REPORT] Test 6: Decode Error Interrupt (Err_IrqEn + Err_Irq W1C)\r\n");
    printf("----------------------------------------------------------------------\r\n");
    printf("  Result:        [%s]\r\n", (sr_ok && w1c_ok) ? "PASS" : "FAIL");
    printf("  IRQ Count:     %u, SR(before W1C)=0x%08X, SR(after W1C)=0x%08X\r\n", irq_cnt, sr, sr_cleared);
    printf("----------------------------------------------------------------------\r\n\r\n");
    fflush(stdout);

    close(uio_fd);
    return (sr_ok && w1c_ok) ? 0 : -1;
}

int main(int argc, char **argv) {
    int batch_mode = 0;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--batch") == 0) {
            batch_mode = 1;
        }
    }

    if (getenv("VFPGA_INTERACTIVE") != NULL) {
        batch_mode = 0;
    }

    /* Open UART serial console and redirect stdout/stderr */
#ifdef FBB_DEV_PATH_SERIAL
    const char *uart_path = FBB_DEV_PATH_SERIAL;
#else
    const char *uart_path = "/dev/ttyPS0";
#endif
    int uart_fd = open(uart_path, O_RDWR | O_NOCTTY);
    if (uart_fd >= 0) {
        struct termios options;
        tcgetattr(uart_fd, &options);
        cfmakeraw(&options);
        tcsetattr(uart_fd, TCSANOW, &options);
        dup2(uart_fd, STDOUT_FILENO);
        dup2(uart_fd, STDERR_FILENO);
    }

    /* Open /dev/mem with O_SYNC flag:
     * - On Real Zynq Hardware: Maps physical memory as Uncached (Device) or use DMA API / coherent buffers.
     * - On F-BB (Host PC): C-Shim transparently redirects to POSIX SHM.
     */
    int fd = open("/dev/mem", O_RDWR | O_SYNC);
    if (fd < 0) {
        perror("Failed to open /dev/mem");
        return 1;
    }

    volatile uint32_t *cdma = (volatile uint32_t *)mmap(NULL, 0x1000, PROT_READ | PROT_WRITE, MAP_SHARED, fd, CDMA_BASE_ADDR);
    volatile uint32_t *gpio = (volatile uint32_t *)mmap(NULL, 0x1000, PROT_READ | PROT_WRITE, MAP_SHARED, fd, GPIO_BASE_ADDR);
    uint32_t *src_mem = (uint32_t *)mmap(NULL, 0x1000, PROT_READ | PROT_WRITE, MAP_SHARED, fd, SRC_MEM_ADDR);
    uint32_t *dst_mem = (uint32_t *)mmap(NULL, 0x1000, PROT_READ | PROT_WRITE, MAP_SHARED, fd, DST_MEM_ADDR);

    if (cdma == MAP_FAILED || gpio == MAP_FAILED || src_mem == MAP_FAILED || dst_mem == MAP_FAILED) {
        perror("mmap failed");
        close(fd);
        return 1;
    }

    /* Configure Xilinx XPS GPIO TRI register (Offset 0x04) to 0xFFFFFFFF (All 16 pins as Inputs) */
    gpio[1] = 0xFFFFFFFF;

    if (batch_mode) {
        /* Sequential Batch Regression Mode */
        printf("======================================================================\r\n");
        printf(" F-BB Scenario 20: Zynq AXI CDMA Emulation Test (PG034 Simple-Mode)\r\n");
        printf("======================================================================\r\n\r\n");
        if (test_normal_transfer(cdma, src_mem, dst_mem) != 0) return 1;
        if (test_decode_error(cdma, dst_mem) != 0) return 1;
        if (test_partial_transfer(cdma, src_mem, dst_mem) != 0) return 1;
        if (test_alignment_error(cdma, dst_mem) != 0) return 1;
        if (test_hw_cdma_auto_transfer_and_irq(cdma, src_mem, dst_mem) != 0) return 1;
        if (test_error_irq_and_w1c(cdma, dst_mem) != 0) return 1;
        printf(">>> ALL SCENARIO 20 DMA TESTS PASSED SUCCESSFULLY! <<<\r\n");
        return 0;
    } else {
        /* Interactive GPIO Mode for Web Dashboard (start_lab.sh) */
        print_help_menu();

        uint32_t last_gpio = 0xFFFFFFFF;
        while (1) {
            uint32_t gpio_val = gpio[0];
            if (gpio_val != last_gpio) {
                uint32_t diff = gpio_val ^ (last_gpio == 0xFFFFFFFF ? 0 : last_gpio);
                last_gpio = gpio_val;

                /* Trigger test on rising edge (pin state HIGH) */
                if ((diff & 0x01) && (gpio_val & 0x01)) {
                    test_normal_transfer(cdma, src_mem, dst_mem);
                } else if ((diff & 0x02) && (gpio_val & 0x02)) {
                    test_decode_error(cdma, dst_mem);
                } else if ((diff & 0x04) && (gpio_val & 0x04)) {
                    test_partial_transfer(cdma, src_mem, dst_mem);
                } else if ((diff & 0x08) && (gpio_val & 0x08)) {
                    test_alignment_error(cdma, dst_mem);
                } else if ((diff & 0x10) && (gpio_val & 0x10)) {
                    test_hw_cdma_auto_transfer_and_irq(cdma, src_mem, dst_mem);
                } else if ((diff & 0x20) && (gpio_val & 0x20)) {
                    test_error_irq_and_w1c(cdma, dst_mem);
                }
            }
            usleep(100000); // 100ms polling
        }
    }

    return 0;
}
