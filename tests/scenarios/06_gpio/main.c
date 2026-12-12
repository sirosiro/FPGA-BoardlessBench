/**
 * @file main.c
 * @intent:responsibility AXI GPIO コントローラ（/dev/uio1）の入出力ピン制御および TRI 方向レジスタ設定を検証する。
 * @intent:rationale      118 ピン仮想 GPIO バスの双方向ピン切り替えおよびデータ読み出しをテストする。
 * @intent:pre-condition  GPIO デバイスノード（xlnx,xps-gpio）が定義されていること。
 */

#include <stdio.h>
#include <stdlib.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>
#include <stdint.h>
#include <errno.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/ioctl.h>
#include <linux/gpio.h>

#include "vfpga_device_config.h"
#define UIO_DEVICE FBB_DEV_PATH_VFPGA_GPIO
#define REG_SIZE 1024

int main() {
    printf("--- AXI GPIO Test Start ---\n");
    fflush(stdout);

    int fd = open(UIO_DEVICE, O_RDWR);
    if (fd == -1) {
        perror("open failed");
        return 1;
    }

    volatile uint32_t *regs = mmap(NULL, REG_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (regs == MAP_FAILED) {
        perror("mmap failed");
        close(fd);
        return 1;
    }

    // AXI GPIO offsets (divided by 4 for uint32_t pointer arithmetic)
    // DATA = 0x00 / 4 = 0
    // TRI  = 0x04 / 4 = 1
    // DATA2 = 0x08 / 4 = 2
    // TRI2  = 0x0C / 4 = 3

    // Set Channel 1 (DATA) as output (TRI = 0x00000000)
    printf("[App] Configuring Channel 1 as output...\n");
    fflush(stdout);
    regs[1] = 0x00000000;

    // Set Channel 2 (DATA2) as input (TRI2 = 0xFFFFFFFF)
    printf("[App] Configuring Channel 2 as input...\n");
    fflush(stdout);
    regs[3] = 0xFFFFFFFF;

    // Toggle some outputs on Channel 1
    const char *interactive_env = getenv("VFPGA_INTERACTIVE");
    int is_interactive = (interactive_env != NULL && interactive_env[0] == '1');
    
    if (is_interactive) {
        printf("[App] Blinking LEDs on Channel 1. Open the dashboard to view!\n");
        printf("[App] Press Ctrl+C to stop the test.\n");
    } else {
        printf("[App] Automated test mode detected. Running for 5 iterations...\n");
    }
    fflush(stdout);
    
    int i = 0;
    while (is_interactive || i < 5) {
        uint32_t out_val = (1 << (i % 8)); // Cycle through 8 bits
        printf("[App] Writing 0x%08X to DATA (Channel 1)...\n", out_val);
        regs[0] = out_val;
        
        // Read from Channel 2
        uint32_t in_val = regs[2];
        printf("[App] Read 0x%08X from DATA2 (Channel 2)...\n", in_val);
        fflush(stdout);
        
        if (is_interactive) {
            sleep(1);
        } else {
            usleep(50000); // 50ms in batch test
        }
        i++;
    }

    printf("[App] GPIO Test Complete.\n");
    fflush(stdout);

    munmap((void *)regs, REG_SIZE);
    close(fd);

    // Verify /dev/gpiochip0 (ABI v1 & v2 synchronous ioctl interface)
    struct stat gpio_st;
    if (access("/dev/gpiochip0", R_OK | W_OK) != 0 || stat("/dev/gpiochip0", &gpio_st) != 0 || !S_ISCHR(gpio_st.st_mode)) {
        fprintf(stderr, "[App] ERROR: /dev/gpiochip0 stat/access failed\n");
        return 1;
    }
    int chip_fd = open("/dev/gpiochip0", O_RDWR);
    if (chip_fd < 0) {
        perror("open /dev/gpiochip0 failed");
        return 1;
    }
    struct gpiochip_info cinfo;
    if (ioctl(chip_fd, GPIO_GET_CHIPINFO_IOCTL, &cinfo) != 0 || cinfo.lines < 64) {
        fprintf(stderr, "[App] ERROR: GPIO_GET_CHIPINFO_IOCTL failed (lines=%u)\n", cinfo.lines);
        close(chip_fd);
        return 1;
    }

    // ABI v1 line handle request + set/get values
    struct gpiohandle_request v1_req;
    memset(&v1_req, 0, sizeof(v1_req));
    v1_req.lineoffsets[0] = 0;
    v1_req.flags = GPIOHANDLE_REQUEST_OUTPUT;
    v1_req.default_values[0] = 1;
    v1_req.lines = 1;
    snprintf(v1_req.consumer_label, sizeof(v1_req.consumer_label), "fbb-v1-test");
    if (ioctl(chip_fd, GPIO_GET_LINEHANDLE_IOCTL, &v1_req) != 0 || v1_req.fd < 0) {
        perror("GPIO_GET_LINEHANDLE_IOCTL failed");
        close(chip_fd);
        return 1;
    }
    struct gpiohandle_data v1_data;
    memset(&v1_data, 0, sizeof(v1_data));
    if (ioctl(v1_req.fd, GPIOHANDLE_GET_LINE_VALUES_IOCTL, &v1_data) != 0 || v1_data.values[0] != 1) {
        fprintf(stderr, "[App] ERROR: v1 GET_LINE_VALUES mismatch (%u)\n", v1_data.values[0]);
        close(v1_req.fd);
        close(chip_fd);
        return 1;
    }
    v1_data.values[0] = 0;
    if (ioctl(v1_req.fd, GPIOHANDLE_SET_LINE_VALUES_IOCTL, &v1_data) != 0 ||
        ioctl(v1_req.fd, GPIOHANDLE_GET_LINE_VALUES_IOCTL, &v1_data) != 0 || v1_data.values[0] != 0) {
        fprintf(stderr, "[App] ERROR: v1 SET/GET_LINE_VALUES failed\n");
        close(v1_req.fd);
        close(chip_fd);
        return 1;
    }
    close(v1_req.fd);

    // ABI v2 line request + lineinfo USED check + set/get values
    struct gpio_v2_line_request v2_req;
    memset(&v2_req, 0, sizeof(v2_req));
    v2_req.offsets[0] = 2;
    v2_req.offsets[1] = 3;
    v2_req.num_lines = 2;
    v2_req.config.flags = GPIO_V2_LINE_FLAG_OUTPUT;
    v2_req.config.num_attrs = 1;
    v2_req.config.attrs[0].mask = 0x3ULL;
    v2_req.config.attrs[0].attr.id = GPIO_V2_LINE_ATTR_ID_OUTPUT_VALUES;
    v2_req.config.attrs[0].attr.values = 0x1ULL;
    snprintf(v2_req.consumer, sizeof(v2_req.consumer), "fbb-v2-test");
    if (ioctl(chip_fd, GPIO_V2_GET_LINE_IOCTL, &v2_req) != 0 || v2_req.fd < 0) {
        perror("GPIO_V2_GET_LINE_IOCTL failed");
        close(chip_fd);
        return 1;
    }
    struct gpio_v2_line_info v2_li;
    memset(&v2_li, 0, sizeof(v2_li));
    v2_li.offset = 2;
    if (ioctl(chip_fd, GPIO_V2_GET_LINEINFO_IOCTL, &v2_li) != 0 || !(v2_li.flags & GPIO_V2_LINE_FLAG_USED)) {
        fprintf(stderr, "[App] ERROR: GPIO_V2_GET_LINEINFO_IOCTL USED flag missing\n");
        close(v2_req.fd);
        close(chip_fd);
        return 1;
    }
    struct gpio_v2_line_values v2_vals = { .bits = 0, .mask = 0x3ULL };
    if (ioctl(v2_req.fd, GPIO_V2_LINE_GET_VALUES_IOCTL, &v2_vals) != 0 || (v2_vals.bits & 0x3ULL) != 0x1ULL) {
        fprintf(stderr, "[App] ERROR: v2 GET_VALUES mismatch (bits=0x%llx)\n", (unsigned long long)v2_vals.bits);
        close(v2_req.fd);
        close(chip_fd);
        return 1;
    }
    v2_vals.bits = 0x2ULL;
    if (ioctl(v2_req.fd, GPIO_V2_LINE_SET_VALUES_IOCTL, &v2_vals) != 0 ||
        ioctl(v2_req.fd, GPIO_V2_LINE_GET_VALUES_IOCTL, &v2_vals) != 0 || (v2_vals.bits & 0x3ULL) != 0x2ULL) {
        fprintf(stderr, "[App] ERROR: v2 SET/GET_VALUES mismatch (bits=0x%llx)\n", (unsigned long long)v2_vals.bits);
        close(v2_req.fd);
        close(chip_fd);
        return 1;
    }
    close(v2_req.fd);

    // Edge event request cleanly returns ENOTSUP in synchronous Medium-scope mode
    struct gpioevent_request ev_req;
    memset(&ev_req, 0, sizeof(ev_req));
    errno = 0;
    if (ioctl(chip_fd, GPIO_GET_LINEEVENT_IOCTL, &ev_req) != -1 || errno != ENOTSUP) {
        fprintf(stderr, "[App] ERROR: Expected ENOTSUP for GPIO_GET_LINEEVENT_IOCTL, got errno=%d\n", errno);
        close(chip_fd);
        return 1;
    }
    close(chip_fd);
    printf("[App] SUCCESS: /dev/gpiochip0 ABI v1 & v2 ioctl tests passed!\n");
    return 0;
}
