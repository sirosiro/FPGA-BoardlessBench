#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <termios.h>
#include <unistd.h>

/* PG021 AXI DMA Simple-Mode Register Offsets */
#define MM2S_DMACR    0x00u
#define MM2S_DMASR    0x04u
#define MM2S_SA       0x18u
#define MM2S_LENGTH   0x28u
#define S2MM_DMACR    0x30u
#define S2MM_DMASR    0x34u
#define S2MM_DA       0x48u
#define S2MM_LENGTH   0x58u

#define DMACR_RS        (1u << 0)
#define DMACR_RESET     (1u << 2)
#define DMACR_IOC_IRQEN (1u << 12)
#define DMASR_IDLE      (1u << 1)
#define DMASR_ERR_MASK  ((1u << 4) | (1u << 6))
#define DMASR_IOC_IRQ   (1u << 12)

#define DMA_BIDIRECTIONAL 0u
#define DMA_TO_DEVICE     1u
#define DMA_FROM_DEVICE   2u

#define VIOLATION_LOG "/tmp/fbb_protocol_violations.log"
#define XFER_WORDS    256u
#define XFER_BYTES    (XFER_WORDS * 4u)
#define XOR_MASK_VAL  0xA5A55A5Au

static volatile sig_atomic_t g_stop = 0;

static void handle_sig(int sig) {
    (void)sig;
    g_stop = 1;
}

static inline void mmio_write(volatile uint32_t *base, uint32_t off, uint32_t val) {
    base[off / 4u] = val;
    __sync_synchronize();
}

static inline uint32_t mmio_read(volatile uint32_t *base, uint32_t off) {
    __sync_synchronize();
    return base[off / 4u];
}

static int read_sysfs_u64(const char *path, uint64_t *out) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    char buf[64];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) return -1;
    buf[n] = '\0';
    char *endp = NULL;
    unsigned long long v = strtoull(buf, &endp, 0);
    if (endp == buf) return -1;
    *out = (uint64_t)v;
    return 0;
}

static int write_sysfs_u64(const char *path, uint64_t val) {
    int fd = open(path, O_WRONLY);
    if (fd < 0) return -1;
    char buf[64];
    int len = snprintf(buf, sizeof(buf), "%llu", (unsigned long long)val);
    ssize_t n = write(fd, buf, (size_t)len);
    close(fd);
    return (n == len) ? 0 : -1;
}

static int udmabuf_sync(const char *dev, uint64_t offset, uint64_t size, uint64_t direction, bool for_cpu) {
    char p[256];
    snprintf(p, sizeof(p), "/sys/class/u-dma-buf/%s/sync_offset", dev);
    if (write_sysfs_u64(p, offset) != 0) return -1;
    snprintf(p, sizeof(p), "/sys/class/u-dma-buf/%s/sync_size", dev);
    if (write_sysfs_u64(p, size) != 0) return -1;
    snprintf(p, sizeof(p), "/sys/class/u-dma-buf/%s/sync_direction", dev);
    if (write_sysfs_u64(p, direction) != 0) return -1;
    snprintf(p, sizeof(p), "/sys/class/u-dma-buf/%s/%s", dev, for_cpu ? "sync_for_cpu" : "sync_for_device");
    return write_sysfs_u64(p, 1);
}

static int axi_dma_reset(volatile uint32_t *dma) {
    mmio_write(dma, MM2S_DMACR, DMACR_RESET);
    for (int i = 0; i < 200; i++) {
        if (((mmio_read(dma, MM2S_DMACR) | mmio_read(dma, S2MM_DMACR)) & DMACR_RESET) == 0 &&
            (mmio_read(dma, MM2S_DMASR) & DMASR_IDLE) &&
            (mmio_read(dma, S2MM_DMASR) & DMASR_IDLE)) {
            return 0;
        }
        usleep(1000);
    }
    return -1;
}

static int run_dma_xfer(volatile uint32_t *dma, uint32_t sa, uint32_t da, uint32_t len) {
    if (axi_dma_reset(dma) != 0) return -1;
    mmio_write(dma, S2MM_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, S2MM_DA, da);
    mmio_write(dma, S2MM_LENGTH, len);

    mmio_write(dma, MM2S_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, MM2S_SA, sa);
    mmio_write(dma, MM2S_LENGTH, len);

    for (int i = 0; i < 2000; i++) {
        uint32_t ms = mmio_read(dma, MM2S_DMASR);
        uint32_t ss = mmio_read(dma, S2MM_DMASR);
        if ((ms & (DMASR_IOC_IRQ | DMASR_ERR_MASK)) && (ss & (DMASR_IOC_IRQ | DMASR_ERR_MASK))) {
            mmio_write(dma, MM2S_DMASR, DMASR_IOC_IRQ);
            mmio_write(dma, S2MM_DMASR, DMASR_IOC_IRQ);
            return ((ms | ss) & DMASR_ERR_MASK) ? -1 : 0;
        }
        usleep(1000);
    }
    return -1;
}

static void clear_violation_log(void) {
    unlink(VIOLATION_LOG);
}

static int count_violations_matching(const char *substr1, const char *substr2) {
    FILE *f = fopen(VIOLATION_LOG, "r");
    if (!f) return 0;
    char line[512];
    int count = 0;
    while (fgets(line, sizeof(line), f)) {
        if (!strstr(line, "UDMABUF_CACHE_VIOLATION")) continue;
        if (substr1 && !strstr(line, substr1)) continue;
        if (substr2 && !strstr(line, substr2)) continue;
        count++;
    }
    fclose(f);
    return count;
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
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    return fd;
}

static void set_stdin_nonblocking(void) {
    struct termios tt;
    if (tcgetattr(STDIN_FILENO, &tt) == 0) {
        tt.c_lflag &= ~(ICANON | ECHO);
        tcsetattr(STDIN_FILENO, TCSANOW, &tt);
    }
    int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (flags >= 0) fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);
}

static void print_interactive_menu(void) {
    printf("\n============================================================\n");
    printf("  20d_udmabuf_dma_stream: Interactive Lab Mode\n");
    printf("  Dashboard: http://localhost:8080 (Transaction Logger)\n");
    printf("============================================================\n");
    printf("  GPIO Pin / UART Key:\n");
    printf("    B0 / 1 : Valid sync_for_device -> DMA -> sync_for_cpu (0 violations)\n");
    printf("    B1 / 2 : Inject missing_sync_for_device (DMA_READ)\n");
    printf("    B2 / 3 : Inject wrong_direction (DMA_READ & CPU_SYNC)\n");
    printf("    B3 / 4 : Inject range_not_covered (partial sync)\n");
    printf("    B4 / 5 : Inject sync_range_overflow (offset+size > buf)\n");
    printf("    B5 / 6 : Inject missing_sync_for_cpu (DMA overwrite)\n");
    printf("    B6 / 7 : Coherent dma-coherent transfer (udmabuf2, 0 violations)\n");
    printf("    B7 / 8 : Run full automated suite (Tests 1..14)\n");
    printf("    h      : Show menu    q : Quit\n");
    printf("============================================================\n\n");
    fflush(stdout);
}

static int run_batch_suite(volatile uint32_t *dma, volatile uint32_t *ctl) {
    uint64_t src_phys = 0, src_size = 0, dst_phys = 0, dst_size = 0;
    if (read_sysfs_u64("/sys/class/u-dma-buf/udmabuf0/phys_addr", &src_phys) != 0 ||
        read_sysfs_u64("/sys/class/u-dma-buf/udmabuf0/size", &src_size) != 0 ||
        read_sysfs_u64("/sys/class/u-dma-buf/udmabuf1/phys_addr", &dst_phys) != 0 ||
        read_sysfs_u64("/sys/class/u-dma-buf/udmabuf1/size", &dst_size) != 0) {
        fprintf(stderr, "[FAIL] Test 1: Failed to read /sys/class/u-dma-buf metadata\n");
        return 1;
    }
    if (access("/dev/udmabuf0", R_OK | W_OK) != 0 || access("/dev/udmabuf1", R_OK | W_OK) != 0) {
        fprintf(stderr, "[FAIL] Test 1: access(/dev/udmabuf*) failed\n");
        return 1;
    }
    if (src_phys != 0x40000000u || src_size != 0x4000u || dst_phys != 0x40010000u || dst_size != 0x4000u) {
        fprintf(stderr, "[FAIL] Test 1: Unexpected sysfs values src=(0x%llx,%llu) dst=(0x%llx,%llu)\n",
                (unsigned long long)src_phys, (unsigned long long)src_size,
                (unsigned long long)dst_phys, (unsigned long long)dst_size);
        return 1;
    }

    int fd_src = open("/dev/udmabuf0", O_RDWR);
    int fd_dst = open("/dev/udmabuf1", O_RDWR);
    if (fd_src < 0 || fd_dst < 0) {
        perror("[FAIL] Test 1: open udmabuf");
        return 1;
    }

    /* Out-of-bounds mmap must fail cleanly with EINVAL */
    void *oob = mmap(NULL, (size_t)src_size + 4096u, PROT_READ | PROT_WRITE, MAP_SHARED, fd_src, 0);
    if (oob != MAP_FAILED) {
        fprintf(stderr, "[FAIL] Test 1: Out-of-bounds udmabuf mmap unexpectedly succeeded\n");
        return 1;
    }

    volatile uint32_t *src = (volatile uint32_t *)mmap(NULL, (size_t)src_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd_src, 0);
    volatile uint32_t *dst = (volatile uint32_t *)mmap(NULL, (size_t)dst_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd_dst, 0);
    if (src == MAP_FAILED || dst == MAP_FAILED) {
        perror("[FAIL] Test 1: mmap udmabuf");
        return 1;
    }
    printf("[PASS] Test 1: sysfs discovery (udmabuf0=0x%08llX, udmabuf1=0x%08llX, 16KiB) + OOB mmap guard\n",
           (unsigned long long)src_phys, (unsigned long long)dst_phys);

    /* Test 2: Proper cache-synced DMA transfer (0 violations, bit-exact XOR) */
    clear_violation_log();
    mmio_write(ctl, 0x00u, XOR_MASK_VAL);
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        src[i] = 0x11000000u | i;
        dst[i] = 0u;
    }
    __sync_synchronize();
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true) != 0) return 1;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        uint32_t exp = (0x11000000u | i) ^ XOR_MASK_VAL;
        if (dst[i] != exp) {
            fprintf(stderr, "[FAIL] Test 2: data mismatch at %u (got=0x%08X exp=0x%08X)\n", i, dst[i], exp);
            return 1;
        }
    }
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    printf("[PASS] Test 2: Proper sync_for_device -> AXI DMA -> sync_for_cpu (bit-exact, 0 violations)\n");

    /* Test 3: Missing sync_for_device */
    clear_violation_log();
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true) != 0) return 1;
    if (count_violations_matching("dev=udmabuf0", "reason=missing_sync_for_device") < 1) return 1;
    printf("[PASS] Test 3: Missing sync_for_device detected\n");

    /* Test 4: Wrong sync_direction */
    clear_violation_log();
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_FROM_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_TO_DEVICE, true) != 0) return 1;
    if (count_violations_matching("dev=udmabuf0", "reason=wrong_direction") < 1 ||
        count_violations_matching("dev=udmabuf1", "reason=wrong_direction") < 1) return 1;
    printf("[PASS] Test 4: Wrong sync_direction detected (DMA_READ & CPU_SYNC)\n");

    /* Test 5: Partial / uncovered sync range */
    clear_violation_log();
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES / 2u, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", 0, XFER_BYTES / 2u, DMA_FROM_DEVICE, true) != 0) return 1;
    if (count_violations_matching("dev=udmabuf0", "reason=range_not_covered") < 1 ||
        count_violations_matching("dev=udmabuf1", "reason=range_not_covered") < 1) return 1;
    printf("[PASS] Test 5: Partial uncovered sync range detected (DMA_READ & CPU_SYNC)\n");

    /* Test 6: Out-of-bounds sync_offset + sync_size > buffer size */
    clear_violation_log();
    if (udmabuf_sync("udmabuf0", 0, src_size * 2u, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", dst_size - 4096u, 8192u, DMA_FROM_DEVICE, true) != 0) return 1;
    if (count_violations_matching("dev=udmabuf0", "reason=sync_range_overflow") < 1 ||
        count_violations_matching("dev=udmabuf1", "reason=sync_range_overflow") < 1) return 1;
    printf("[PASS] Test 6: Out-of-bounds sync range overflow detected\n");

    /* Test 7b: Consecutive DMA write overwrite without sync_for_cpu */
    clear_violation_log();
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (count_violations_matching("dev=udmabuf1", "op=DMA_WRITE") < 1 ||
        count_violations_matching("dev=udmabuf1", "reason=missing_sync_for_cpu") < 1) return 1;
    if (udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true) != 0) return 1;
    printf("[PASS] Test 7b: Missing sync_for_cpu detected on consecutive DMA overwrite\n");

    /* Test 7: Missing sync_for_cpu detected upon munmap */
    clear_violation_log();
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    munmap((void *)dst, (size_t)dst_size);
    if (count_violations_matching("dev=udmabuf1", "reason=missing_sync_for_cpu") < 1) return 1;
    printf("[PASS] Test 7: Missing sync_for_cpu detected on munmap\n");

    munmap((void *)src, (size_t)src_size);
    close(fd_src);
    close(fd_dst);

    /* Test 8: O_SYNC coherent open */
    clear_violation_log();
    fd_src = open("/dev/udmabuf0", O_RDWR | O_SYNC);
    fd_dst = open("/dev/udmabuf1", O_RDWR | O_SYNC);
    if (fd_src < 0 || fd_dst < 0) return 1;
    src = (volatile uint32_t *)mmap(NULL, (size_t)src_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd_src, 0);
    dst = (volatile uint32_t *)mmap(NULL, (size_t)dst_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd_dst, 0);
    if (src == MAP_FAILED || dst == MAP_FAILED) return 1;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        src[i] = 0x22000000u | i;
        dst[i] = 0u;
    }
    __sync_synchronize();
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        if (dst[i] != ((0x22000000u | i) ^ XOR_MASK_VAL)) return 1;
    }
    munmap((void *)src, (size_t)src_size);
    munmap((void *)dst, (size_t)dst_size);
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    close(fd_src);
    close(fd_dst);
    printf("[PASS] Test 8: O_SYNC coherent mode transfers cleanly with 0 violations\n");

    /* False-positive checks on valid non-O_SYNC usage patterns */
    fd_src = open("/dev/udmabuf0", O_RDWR);
    fd_dst = open("/dev/udmabuf1", O_RDWR);
    if (fd_src < 0 || fd_dst < 0) return 1;
    src = (volatile uint32_t *)mmap(NULL, (size_t)src_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd_src, 0);
    dst = (volatile uint32_t *)mmap(NULL, (size_t)dst_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd_dst, 0);
    if (src == MAP_FAILED || dst == MAP_FAILED) return 1;

    /* Test 9: close(fd) immediately after mmap() */
    close(fd_src);
    close(fd_dst);
    clear_violation_log();
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        src[i] = 0x33000000u | i;
        dst[i] = 0u;
    }
    __sync_synchronize();
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true) != 0) return 1;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        if (dst[i] != ((0x33000000u | i) ^ XOR_MASK_VAL)) return 1;
    }
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    printf("[PASS] Test 9: close(fd) right after mmap() produces 0 false violations\n");

    /* Test 10: DMA_BIDIRECTIONAL (0) round-trip */
    clear_violation_log();
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        src[i] = 0x44000000u | i;
        dst[i] = 0u;
    }
    __sync_synchronize();
    if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_BIDIRECTIONAL, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_BIDIRECTIONAL, true) != 0) return 1;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        if (dst[i] != ((0x44000000u | i) ^ XOR_MASK_VAL)) return 1;
    }
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    printf("[PASS] Test 10: DMA_BIDIRECTIONAL round-trip produces 0 violations\n");

    /* Test 11: Non-zero sub-range offset sync */
    clear_violation_log();
    const uint32_t sub_off = 0x1000u;
    const uint32_t sub_word_off = sub_off / 4u;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        src[sub_word_off + i] = 0x55000000u | i;
        dst[sub_word_off + i] = 0u;
    }
    __sync_synchronize();
    if (udmabuf_sync("udmabuf0", sub_off, XFER_BYTES, DMA_TO_DEVICE, false) != 0) return 1;
    if (run_dma_xfer(dma, (uint32_t)src_phys + sub_off, (uint32_t)dst_phys + sub_off, XFER_BYTES) != 0) return 1;
    if (udmabuf_sync("udmabuf1", sub_off, XFER_BYTES, DMA_FROM_DEVICE, true) != 0) return 1;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        if (dst[sub_word_off + i] != ((0x55000000u | i) ^ XOR_MASK_VAL)) return 1;
    }
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    printf("[PASS] Test 11: Non-zero sub-range offset sync (0x1000) produces 0 violations\n");

    /* Test 12: 3 consecutive valid round-trips */
    clear_violation_log();
    for (uint32_t round = 0; round < 3u; round++) {
        for (uint32_t i = 0; i < XFER_WORDS; i++) {
            src[i] = (0x66000000u | (round << 16) | i);
            dst[i] = 0u;
        }
        __sync_synchronize();
        if (udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false) != 0) return 1;
        if (run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES) != 0) return 1;
        if (udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true) != 0) return 1;
        for (uint32_t i = 0; i < XFER_WORDS; i++) {
            if (dst[i] != ((0x66000000u | (round << 16) | i) ^ XOR_MASK_VAL)) return 1;
        }
    }
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    printf("[PASS] Test 12: 3 consecutive valid DMA round-trips produce 0 violations\n");

    /* Test 13: Clean munmap() on src and synced dst */
    clear_violation_log();
    munmap((void *)src, (size_t)src_size);
    munmap((void *)dst, (size_t)dst_size);
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    printf("[PASS] Test 13: Clean munmap() on src (never DMA-written) and synced dst produces 0 violations\n");

    /* Test 14: DTS dma-coherent buffer (udmabuf2) */
    uint64_t coh_phys = 0, coh_size = 0, coh_flag = 0;
    if (read_sysfs_u64("/sys/class/u-dma-buf/udmabuf2/phys_addr", &coh_phys) != 0 ||
        read_sysfs_u64("/sys/class/u-dma-buf/udmabuf2/size", &coh_size) != 0 ||
        read_sysfs_u64("/sys/class/u-dma-buf/udmabuf2/dma_coherent", &coh_flag) != 0 ||
        coh_flag != 1u || coh_phys != 0x40020000u || coh_size != 0x4000u) return 1;
    int fd_coh = open("/dev/udmabuf2", O_RDWR);
    if (fd_coh < 0) return 1;
    volatile uint32_t *coh = (volatile uint32_t *)mmap(NULL, (size_t)coh_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd_coh, 0);
    if (coh == MAP_FAILED) return 1;
    clear_violation_log();
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        coh[i] = 0x77000000u | i;
        coh[XFER_WORDS + i] = 0u;
    }
    __sync_synchronize();
    if (run_dma_xfer(dma, (uint32_t)coh_phys, (uint32_t)coh_phys + XFER_BYTES, XFER_BYTES) != 0) return 1;
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        if (coh[XFER_WORDS + i] != ((0x77000000u | i) ^ XOR_MASK_VAL)) return 1;
    }
    munmap((void *)coh, (size_t)coh_size);
    close(fd_coh);
    if (count_violations_matching(NULL, NULL) != 0) return 1;
    printf("[PASS] Test 14: DTS dma-coherent buffer (udmabuf2) transfers cleanly with 0 violations\n");

    printf("ALL 15 U-DMA-BUF + CACHE-SYNC TESTS PASSED!\n");
    fflush(stdout);
    return 0;
}

static void run_interactive_action(int action, volatile uint32_t *dma, volatile uint32_t *ctl) {
    uint64_t src_phys = 0x40000000u, dst_phys = 0x40010000u, coh_phys = 0x40020000u, buf_sz = 0x4000u;
    (void)read_sysfs_u64("/sys/class/u-dma-buf/udmabuf0/phys_addr", &src_phys);
    (void)read_sysfs_u64("/sys/class/u-dma-buf/udmabuf1/phys_addr", &dst_phys);
    (void)read_sysfs_u64("/sys/class/u-dma-buf/udmabuf2/phys_addr", &coh_phys);
    (void)read_sysfs_u64("/sys/class/u-dma-buf/udmabuf0/size", &buf_sz);
    mmio_write(ctl, 0x00u, XOR_MASK_VAL);

    if (action == 8) {
        (void)run_batch_suite(dma, ctl);
        return;
    }
    if (action == 7) {
        int fd_c = open("/dev/udmabuf2", O_RDWR);
        if (fd_c < 0) return;
        volatile uint32_t *coh = (volatile uint32_t *)mmap(NULL, (size_t)buf_sz, PROT_READ | PROT_WRITE, MAP_SHARED, fd_c, 0);
        close(fd_c);
        if (coh == MAP_FAILED) return;
        for (uint32_t i = 0; i < XFER_WORDS; i++) coh[i] = 0x77000000u | i;
        __sync_synchronize();
        (void)run_dma_xfer(dma, (uint32_t)coh_phys, (uint32_t)coh_phys + XFER_BYTES, XFER_BYTES);
        munmap((void *)coh, (size_t)buf_sz);
        printf("[Lab] Coherent DMA (udmabuf2, dma-coherent) done -> 0 violations expected\n");
        fflush(stdout);
        return;
    }

    int fd_s = open("/dev/udmabuf0", O_RDWR);
    int fd_d = open("/dev/udmabuf1", O_RDWR);
    if (fd_s < 0 || fd_d < 0) {
        if (fd_s >= 0) close(fd_s);
        if (fd_d >= 0) close(fd_d);
        return;
    }
    volatile uint32_t *src = (volatile uint32_t *)mmap(NULL, (size_t)buf_sz, PROT_READ | PROT_WRITE, MAP_SHARED, fd_s, 0);
    volatile uint32_t *dst = (volatile uint32_t *)mmap(NULL, (size_t)buf_sz, PROT_READ | PROT_WRITE, MAP_SHARED, fd_d, 0);
    close(fd_s);
    close(fd_d);
    if (src == MAP_FAILED || dst == MAP_FAILED) {
        if (src != MAP_FAILED) munmap((void *)src, (size_t)buf_sz);
        if (dst != MAP_FAILED) munmap((void *)dst, (size_t)buf_sz);
        return;
    }
    for (uint32_t i = 0; i < XFER_WORDS; i++) {
        src[i] = 0x11000000u | i;
        dst[i] = 0u;
    }
    __sync_synchronize();

    switch (action) {
        case 1:
            (void)udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false);
            (void)run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES);
            (void)udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true);
            printf("[Lab] B0/1 Valid sync -> DMA -> sync_for_cpu completed\n");
            break;
        case 2:
            (void)run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES);
            (void)udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true);
            printf("[Lab] B1/2 Injected missing_sync_for_device -> check Transaction Logger\n");
            break;
        case 3:
            (void)udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_FROM_DEVICE, false);
            (void)run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES);
            (void)udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_TO_DEVICE, true);
            printf("[Lab] B2/3 Injected wrong_direction -> check Transaction Logger\n");
            break;
        case 4:
            (void)udmabuf_sync("udmabuf0", 0, XFER_BYTES / 2u, DMA_TO_DEVICE, false);
            (void)run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES);
            (void)udmabuf_sync("udmabuf1", 0, XFER_BYTES / 2u, DMA_FROM_DEVICE, true);
            printf("[Lab] B3/4 Injected range_not_covered -> check Transaction Logger\n");
            break;
        case 5:
            (void)udmabuf_sync("udmabuf0", 0, buf_sz * 2u, DMA_TO_DEVICE, false);
            (void)run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES);
            (void)udmabuf_sync("udmabuf1", buf_sz - 4096u, 8192u, DMA_FROM_DEVICE, true);
            printf("[Lab] B4/5 Injected sync_range_overflow -> check Transaction Logger\n");
            break;
        case 6:
            (void)udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false);
            (void)run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES);
            (void)udmabuf_sync("udmabuf0", 0, XFER_BYTES, DMA_TO_DEVICE, false);
            (void)run_dma_xfer(dma, (uint32_t)src_phys, (uint32_t)dst_phys, XFER_BYTES);
            (void)udmabuf_sync("udmabuf1", 0, XFER_BYTES, DMA_FROM_DEVICE, true);
            printf("[Lab] B5/6 Injected missing_sync_for_cpu (overwrite) -> check Transaction Logger\n");
            break;
        default:
            break;
    }
    munmap((void *)src, (size_t)buf_sz);
    munmap((void *)dst, (size_t)buf_sz);
    fflush(stdout);
}

int main(void) {
    signal(SIGINT, handle_sig);
    signal(SIGTERM, handle_sig);

    const char *interactive_env = getenv("FBB_INTERACTIVE");
    if (!interactive_env) interactive_env = getenv("VFPGA_INTERACTIVE");
    bool is_interactive = (interactive_env != NULL && interactive_env[0] == '1');

    printf("=== 20d_udmabuf_dma_stream: u-dma-buf + Lightweight Cache-Sync Verification ===\n");

    int fd_dma = open("/dev/uio0", O_RDWR);
    int fd_ctl = open("/dev/uio1", O_RDWR);
    int fd_gpio = open("/dev/uio2", O_RDWR);
    if (fd_dma < 0 || fd_ctl < 0) {
        perror("open(/dev/uio0 or /dev/uio1)");
        return 1;
    }
    volatile uint32_t *dma = (volatile uint32_t *)mmap(NULL, 0x1000u, PROT_READ | PROT_WRITE, MAP_SHARED, fd_dma, 0);
    volatile uint32_t *ctl = (volatile uint32_t *)mmap(NULL, 0x1000u, PROT_READ | PROT_WRITE, MAP_SHARED, fd_ctl, 0);
    volatile uint32_t *gpio = NULL;
    if (dma == MAP_FAILED || ctl == MAP_FAILED) {
        perror("mmap(dma/ctl)");
        return 1;
    }
    if (fd_gpio >= 0) {
        gpio = (volatile uint32_t *)mmap(NULL, 0x1000u, PROT_READ | PROT_WRITE, MAP_SHARED, fd_gpio, 0);
        if (gpio != MAP_FAILED) {
            mmio_write(gpio, 0x04u, 0xFFFFFFFFu); /* All GPIO pins as inputs */
        } else {
            gpio = NULL;
        }
    }

    if (!is_interactive) {
        int rc = run_batch_suite(dma, ctl);
        if (gpio) munmap((void *)gpio, 0x1000u);
        munmap((void *)dma, 0x1000u);
        munmap((void *)ctl, 0x1000u);
        if (fd_gpio >= 0) close(fd_gpio);
        close(fd_dma);
        close(fd_ctl);
        return rc;
    }

    /* Interactive Lab Mode (fbb lab 20d) */
    int uart_fd = setup_uart_console();
    int input_fd = (uart_fd >= 0) ? uart_fd : STDIN_FILENO;
    if (uart_fd < 0) set_stdin_nonblocking();
    else usleep(500000); /* Allow UART bridge to attach before printing menu */

    print_interactive_menu();
    /* Run one valid synced baseline transfer on startup so registers/data are populated */
    run_interactive_action(1, dma, ctl);

    uint32_t prev_gpio = gpio ? mmio_read(gpio, 0x00u) : 0u;
    while (!g_stop) {
        if (gpio) {
            uint32_t cur = mmio_read(gpio, 0x00u);
            uint32_t rising = cur & ~prev_gpio;
            prev_gpio = cur;
            for (int bit = 0; bit < 8; bit++) {
                if (rising & (1u << bit)) {
                    run_interactive_action(bit + 1, dma, ctl);
                }
            }
        }
        char ch = 0;
        if (read(input_fd, &ch, 1) == 1) {
            if (ch >= '1' && ch <= '8') {
                run_interactive_action(ch - '0', dma, ctl);
            } else if (ch == 'h' || ch == 'H') {
                print_interactive_menu();
            } else if (ch == 'q' || ch == 'Q') {
                break;
            }
        }
        usleep(50000);
    }

    if (uart_fd >= 0) close(uart_fd);

    if (gpio) munmap((void *)gpio, 0x1000u);
    munmap((void *)dma, 0x1000u);
    munmap((void *)ctl, 0x1000u);
    if (fd_gpio >= 0) close(fd_gpio);
    close(fd_dma);
    close(fd_ctl);
    return 0;
}
