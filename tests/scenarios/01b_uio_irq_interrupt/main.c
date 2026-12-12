/**
 * @file main.c
 * @intent:responsibility Linux UIO ドライバの非同期割り込み（eventfd 駆動のブロッキング read）と ACK 処理を検証する。
 * @intent:rationale      ポーリングによる CPU 浪費を避け、ハードウェアタイマー割り込み通知メカニズムを実機同等の read() ブロッキング API でテストする。
 * @intent:pre-condition  UIO デバイスノード（/dev/uio0）およびタイマー割り込み生成ロジックが有効であること。
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <stdint.h>
#include <errno.h>

#define UIO_DEV "/dev/uio0"
#define UIO_TARGET_NAME "vfpga_irq_timer"
#define MMIO_SIZE 0x1000

#define REG_CTRL_OFFSET    0x00
#define REG_STATUS_OFFSET  0x04
#define REG_INT_ACK_OFFSET 0x08
#define REG_CNT_OFFSET     0x0C

static int discover_uio_via_sysfs(const char *target_name, char *out_dev, size_t out_sz, size_t *out_map_size) {
    DIR *dir = opendir("/sys/class/uio");
    if (!dir) {
        perror("opendir(/sys/class/uio) failed");
        return -1;
    }
    struct dirent *ent;
    int found = 0;
    while ((ent = readdir(dir)) != NULL) {
        if (strncmp(ent->d_name, "uio", 3) != 0) continue;
        char name_path[512], size_path[512], name_buf[128], size_buf[64];
        snprintf(name_path, sizeof(name_path), "/sys/class/uio/%s/name", ent->d_name);
        snprintf(size_path, sizeof(size_path), "/sys/class/uio/%s/maps/map0/size", ent->d_name);

        struct stat st;
        if (stat(name_path, &st) != 0 || access(size_path, R_OK) != 0) continue;

        FILE *fn = fopen(name_path, "r");
        if (!fn) continue;
        if (!fgets(name_buf, sizeof(name_buf), fn)) {
            fclose(fn);
            continue;
        }
        fclose(fn);
        name_buf[strcspn(name_buf, "\r\n")] = '\0';
        if (strcmp(name_buf, target_name) != 0) continue;

        FILE *fs = fopen(size_path, "r");
        if (!fs) continue;
        if (fgets(size_buf, sizeof(size_buf), fs)) {
            *out_map_size = (size_t)strtoul(size_buf, NULL, 0);
        }
        fclose(fs);

        snprintf(out_dev, out_sz, "/dev/%s", ent->d_name);
        found = 1;
        break;
    }
    closedir(dir);
    return found ? 0 : -1;
}

int main(int argc, char *argv[]) {
    (void)argc;
    (void)argv;
    printf("=== Scenario 01b: UIO Asynchronous Interrupt (IRQ) Test ===\n");

    char discovered_dev[64] = {0};
    size_t discovered_size = 0;
    if (discover_uio_via_sysfs(UIO_TARGET_NAME, discovered_dev, sizeof(discovered_dev), &discovered_size) != 0 ||
        strcmp(discovered_dev, UIO_DEV) != 0 || discovered_size != MMIO_SIZE) {
        fprintf(stderr, "[FW Main] ERROR: sysfs /sys/class/uio discovery mismatch (dev='%s', size=0x%zx)\n",
                discovered_dev, discovered_size);
        return 1;
    }
    printf("[FW Main] Discovered %s (%s, size=0x%zx) via /sys/class/uio.\n",
           discovered_dev, UIO_TARGET_NAME, discovered_size);

    int fd = open(discovered_dev, O_RDWR);
    if (fd < 0) {
        perror("Failed to open " UIO_DEV);
        return 1;
    }

    volatile uint32_t *regs = (volatile uint32_t *)mmap(NULL, discovered_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (regs == MAP_FAILED) {
        perror("mmap failed");
        close(fd);
        return 1;
    }

    printf("[FW Main] Successfully mapped UIO MMIO registers.\n");

    // Verify poll() blocks and times out cleanly (returns 0) when no IRQ has fired
    struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
    int pret_idle = poll(&pfd, 1, 50);
    if (pret_idle != 0) {
        fprintf(stderr, "[FW Main] ERROR: Expected poll() timeout (0) while idle, got %d (revents=0x%x)\n",
                pret_idle, pfd.revents);
        munmap((void *)regs, discovered_size);
        close(fd);
        return 1;
    }
    printf("[FW Main] Idle poll() timeout check PASSED (returned 0).\n");

    // Verify O_NONBLOCK read() returns -1 with EAGAIN when no IRQ is pending
    int orig_flags = fcntl(fd, F_GETFL, 0);
    if (orig_flags < 0 || fcntl(fd, F_SETFL, orig_flags | O_NONBLOCK) < 0) {
        perror("fcntl O_NONBLOCK failed");
        munmap((void *)regs, discovered_size);
        close(fd);
        return 1;
    }
    uint32_t nb_cnt = 0;
    ssize_t nb_ret = read(fd, &nb_cnt, sizeof(nb_cnt));
    if (nb_ret != -1 || errno != EAGAIN) {
        fprintf(stderr, "[FW Main] ERROR: Expected EAGAIN on non-blocking read(), got ret=%zd errno=%d\n",
                nb_ret, errno);
        munmap((void *)regs, discovered_size);
        close(fd);
        return 1;
    }
    fcntl(fd, F_SETFL, orig_flags);
    printf("[FW Main] Non-blocking read() EAGAIN check PASSED.\n");

    // Enable Hardware Timer
    regs[REG_CTRL_OFFSET / 4] = 0x1;
    printf("[FW Main] Hardware Timer Enabled (CTRL = 1).\n");

    // Unmask UIO Interrupt
    uint32_t unmask = 1;
    if (write(fd, &unmask, sizeof(unmask)) != sizeof(unmask)) {
        perror("uio_unmask (write) failed");
        munmap((void *)regs, discovered_size);
        close(fd);
        return 1;
    }
    printf("[FW Main] UIO Interrupt Unmasked. Waiting for IRQ via poll() + read()...\n");

    pfd.revents = 0;
    int pret_irq = poll(&pfd, 1, 5000);
    if (pret_irq <= 0 || !(pfd.revents & POLLIN)) {
        fprintf(stderr, "[FW Main] ERROR: poll() failed waiting for IRQ (ret=%d, revents=0x%x, errno=%d)\n",
                pret_irq, pfd.revents, errno);
        munmap((void *)regs, discovered_size);
        close(fd);
        return 1;
    }
    printf("[FW Main] poll() woke up with POLLIN.\n");

    // Read IRQ count
    uint32_t irq_count = 0;
    ssize_t read_bytes = read(fd, &irq_count, sizeof(irq_count));
    if (read_bytes != sizeof(irq_count)) {
        fprintf(stderr, "[FW Main] ERROR: read() failed or returned unexpected size: %zd\n", read_bytes);
        munmap((void *)regs, discovered_size);
        close(fd);
        return 1;
    }

    printf("[FW IRQ Handler] Interrupt Received! Accumulated IRQs: %u\n", irq_count);

    // Read STATUS and ACK the interrupt
    uint32_t status = regs[REG_STATUS_OFFSET / 4];
    uint32_t cnt = regs[REG_CNT_OFFSET / 4];
    printf("[FW IRQ Handler] STATUS reg: 0x%08X, CNT reg: %u\n", status, cnt);

    regs[REG_INT_ACK_OFFSET / 4] = 0x1; // INT ACK
    printf("[FW IRQ Handler] INT_ACK written. IRQ successfully handled.\n");

    // Clean exit
    regs[REG_CTRL_OFFSET / 4] = 0x0; // Stop timer
    munmap((void *)regs, discovered_size);
    close(fd);

    printf("=== Scenario 01b Test Result: SUCCESS ===\n");
    return 0;
}
