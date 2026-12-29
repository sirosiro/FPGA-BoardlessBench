#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <termios.h>
#include <unistd.h>

#define EVDEV_PATH     "/dev/input/event0"
#define CTRL_BASE      0x40007000u
#define CTRL_SIZE      0x1000u
#define REG_TOUCH_XY   0x00u
#define REG_TOUCH_DOWN 0x04u
#define REG_EVENT_CNT  0x08u

#define IMG_W          256
#define IMG_H          256
#define HDMI_BMP_PATH  "/tmp/hdmi_output.bmp"
#define HDMI_BMP_TMP   "/tmp/hdmi_output.bmp.tmp"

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

static bool test_bit(const unsigned char *bits, size_t len, unsigned int bit) {
    size_t byte_idx = bit / 8u;
    if (byte_idx >= len) return false;
    return (bits[byte_idx] & (1u << (bit % 8u))) != 0;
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

static int render_touch_bmp(int cx, int cy, int pressed) {
    const uint32_t row_bytes = IMG_W * 3u;
    const uint32_t pix_bytes = row_bytes * IMG_H;
    FILE *fp = fopen(HDMI_BMP_TMP, "wb");
    if (!fp) return -1;

    uint8_t hdr[54];
    memset(hdr, 0, sizeof(hdr));
    hdr[0] = 'B'; hdr[1] = 'M';
    write_le32(&hdr[2], 54u + pix_bytes);
    write_le32(&hdr[10], 54u);
    write_le32(&hdr[14], 40u);
    write_le32(&hdr[18], IMG_W);
    write_le32(&hdr[22], IMG_H);
    write_le16(&hdr[26], 1u);
    write_le16(&hdr[28], 24u);
    write_le32(&hdr[34], pix_bytes);
    if (fwrite(hdr, 1, sizeof(hdr), fp) != sizeof(hdr)) {
        fclose(fp);
        return -1;
    }

    uint8_t row[IMG_W * 3];
    for (int y = IMG_H - 1; y >= 0; y--) {
        for (int x = 0; x < IMG_W; x++) {
            uint8_t r = 18, g = 24, b = 34;
            if ((x & 31) == 0 || (y & 31) == 0) { r = 38; g = 50; b = 68; }
            int dx = x - cx;
            int dy = y - cy;
            if (dx == 0 || dy == 0) {
                r = pressed ? 56 : 120;
                g = pressed ? 189 : 196;
                b = 248;
            }
            if (dx * dx + dy * dy <= (pressed ? 36 : 16)) {
                r = pressed ? 248 : 56;
                g = pressed ? 113 : 189;
                b = pressed ? 113 : 248;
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

static int inject_touch_frame(int fd, int x, int y, int has_btn, int btn_val) {
    struct input_event ev[4];
    int n = 0;
    struct timeval tv;
    gettimeofday(&tv, NULL);
    memset(ev, 0, sizeof(ev));

    ev[n].time = tv; ev[n].type = EV_ABS; ev[n].code = ABS_X; ev[n].value = x; n++;
    ev[n].time = tv; ev[n].type = EV_ABS; ev[n].code = ABS_Y; ev[n].value = y; n++;
    if (has_btn) {
        ev[n].time = tv; ev[n].type = EV_KEY; ev[n].code = BTN_TOUCH; ev[n].value = btn_val; n++;
    }
    ev[n].time = tv; ev[n].type = EV_SYN; ev[n].code = SYN_REPORT; ev[n].value = 0; n++;

    ssize_t bytes = (ssize_t)((size_t)n * sizeof(ev[0]));
    return (write(fd, ev, (size_t)bytes) == bytes) ? 0 : -1;
}

typedef struct {
    int x;
    int y;
    int pressed;
    int syn_count;
} TouchState;

static int read_evdev_until_syn(int fd, TouchState *st, int timeout_ms) {
    struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
    while (1) {
        int pr = poll(&pfd, 1, timeout_ms);
        if (pr <= 0) return -1;
        struct input_event ev;
        ssize_t r = read(fd, &ev, sizeof(ev));
        if (r != (ssize_t)sizeof(ev)) return -1;
        if (ev.type == EV_ABS && ev.code == ABS_X) st->x = ev.value;
        else if (ev.type == EV_ABS && ev.code == ABS_Y) st->y = ev.value;
        else if (ev.type == EV_KEY && ev.code == BTN_TOUCH) st->pressed = ev.value;
        else if (ev.type == EV_SYN && ev.code == SYN_REPORT) {
            st->syn_count++;
            return 0;
        }
    }
}

static int run_batch_suite(volatile uint32_t *ctrl) {
    struct stat st;
    if (access(EVDEV_PATH, R_OK) != 0 || stat(EVDEV_PATH, &st) != 0 || !S_ISCHR(st.st_mode)) {
        fprintf(stderr, "[FAIL] Test 1: access/stat(%s) failed\n", EVDEV_PATH);
        return 1;
    }
    printf("[PASS] Test 1: %s accessible and reported as char device\n", EVDEV_PATH);

    int fd = open(EVDEV_PATH, O_RDWR | O_NONBLOCK);
    if (fd < 0) {
        perror("[FAIL] Test 2: open evdev");
        return 1;
    }

    int ver = 0;
    struct input_id id;
    char name[64] = {0};
    if (ioctl(fd, EVIOCGVERSION, &ver) != 0 || ver != EV_VERSION ||
        ioctl(fd, EVIOCGID, &id) != 0 || id.bustype != BUS_VIRTUAL ||
        ioctl(fd, EVIOCGNAME(sizeof(name)), name) < 0 || name[0] == '\0') {
        fprintf(stderr, "[FAIL] Test 2: ioctl metadata query failed (ver=0x%x name='%s')\n", ver, name);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 2: EVIOCGVERSION=0x%x EVIOCGID=virtual(0x%04x) name='%s'\n", ver, id.vendor, name);

    unsigned char ev_bits[(EV_MAX / 8) + 1] = {0};
    unsigned char key_bits[(KEY_MAX / 8) + 1] = {0};
    unsigned char abs_bits[(ABS_MAX / 8) + 1] = {0};
    if (ioctl(fd, EVIOCGBIT(0, sizeof(ev_bits)), ev_bits) < 0 ||
        ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(key_bits)), key_bits) < 0 ||
        ioctl(fd, EVIOCGBIT(EV_ABS, sizeof(abs_bits)), abs_bits) < 0 ||
        !test_bit(ev_bits, sizeof(ev_bits), EV_SYN) ||
        !test_bit(ev_bits, sizeof(ev_bits), EV_KEY) ||
        !test_bit(ev_bits, sizeof(ev_bits), EV_ABS) ||
        !test_bit(key_bits, sizeof(key_bits), BTN_TOUCH) ||
        !test_bit(abs_bits, sizeof(abs_bits), ABS_X) ||
        !test_bit(abs_bits, sizeof(abs_bits), ABS_Y)) {
        fprintf(stderr, "[FAIL] Test 3: EVIOCGBIT capability bits mismatch\n");
        close(fd);
        return 1;
    }
    printf("[PASS] Test 3: EVIOCGBIT reports EV_SYN/EV_KEY(BTN_TOUCH)/EV_ABS(ABS_X,ABS_Y)\n");

    struct input_absinfo ax = {0}, ay = {0};
    if (ioctl(fd, EVIOCGABS(ABS_X), &ax) != 0 || ioctl(fd, EVIOCGABS(ABS_Y), &ay) != 0 ||
        ax.minimum != 0 || ax.maximum != 255 || ay.minimum != 0 || ay.maximum != 255) {
        fprintf(stderr, "[FAIL] Test 4: EVIOCGABS unexpected x=[%d..%d] y=[%d..%d]\n",
                ax.minimum, ax.maximum, ay.minimum, ay.maximum);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 4: EVIOCGABS bounds x=[0..%d] y=[0..%d]\n", ax.maximum, ay.maximum);

    struct input_event dummy;
    errno = 0;
    ssize_t er = read(fd, &dummy, sizeof(dummy));
    if (er != -1 || errno != EAGAIN) {
        fprintf(stderr, "[FAIL] Test 5: Expected EAGAIN on empty non-blocking read (ret=%zd errno=%d)\n", er, errno);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 5: Empty O_NONBLOCK read returns EAGAIN\n");

    TouchState st_touch = {0};
    if (inject_touch_frame(fd, 120, 48, 1, 1) != 0 ||
        read_evdev_until_syn(fd, &st_touch, 1000) != 0 ||
        st_touch.x != 120 || st_touch.y != 48 || st_touch.pressed != 1 || st_touch.syn_count != 1) {
        fprintf(stderr, "[FAIL] Test 6: down frame mismatch (%d,%d p=%d syn=%d)\n",
                st_touch.x, st_touch.y, st_touch.pressed, st_touch.syn_count);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 6: poll()/read() decoded down=(120,48,pressed=1)\n");

    if (inject_touch_frame(fd, 200, 180, 0, 0) != 0 ||
        read_evdev_until_syn(fd, &st_touch, 1000) != 0 ||
        st_touch.x != 200 || st_touch.y != 180 || st_touch.pressed != 1 ||
        inject_touch_frame(fd, 200, 180, 1, 0) != 0 ||
        read_evdev_until_syn(fd, &st_touch, 1000) != 0 ||
        st_touch.x != 200 || st_touch.y != 180 || st_touch.pressed != 0 || st_touch.syn_count != 3) {
        fprintf(stderr, "[FAIL] Test 7: move/up sequence mismatch (%d,%d p=%d syn=%d)\n",
                st_touch.x, st_touch.y, st_touch.pressed, st_touch.syn_count);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 7: move/up trajectory and BTN_TOUCH release decoded cleanly\n");

    int fd2 = dup(fd);
    if (fd2 < 0 || inject_touch_frame(fd2, 64, 192, 1, 1) != 0 ||
        read_evdev_until_syn(fd2, &st_touch, 1000) != 0 ||
        st_touch.x != 64 || st_touch.y != 192 || st_touch.pressed != 1) {
        fprintf(stderr, "[FAIL] Test 8: dup() lifecycle check failed\n");
        if (fd2 >= 0) close(fd2);
        close(fd);
        return 1;
    }
    mmio_write(ctrl, REG_TOUCH_XY, ((uint32_t)st_touch.y << 16) | (uint32_t)st_touch.x);
    mmio_write(ctrl, REG_TOUCH_DOWN, (uint32_t)st_touch.pressed);
    mmio_write(ctrl, REG_EVENT_CNT, (uint32_t)st_touch.syn_count);
    (void)render_touch_bmp(st_touch.x, st_touch.y, st_touch.pressed);
    close(fd2);
    close(fd);
    printf("[PASS] Test 8: dup()/close() lifecycle + touch_ctrl0 update (xy=0x%08X cnt=%u)\n",
           mmio_read(ctrl, REG_TOUCH_XY), mmio_read(ctrl, REG_EVENT_CNT));
    printf("ALL 8 EVDEV TOUCH TESTS PASSED!\n");
    return 0;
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

static int run_interactive_lab(volatile uint32_t *ctrl) {
    int uart_fd = setup_uart_console();
    int ev_fd = open(EVDEV_PATH, O_RDONLY | O_NONBLOCK);
    if (ev_fd < 0) {
        perror("open(/dev/input/event0)");
        if (uart_fd >= 0) close(uart_fd);
        return 1;
    }
    TouchState st_touch = { .x = 128, .y = 128, .pressed = 0, .syn_count = 0 };
    mmio_write(ctrl, REG_TOUCH_XY, ((uint32_t)st_touch.y << 16) | (uint32_t)st_touch.x);
    mmio_write(ctrl, REG_TOUCH_DOWN, 0u);
    mmio_write(ctrl, REG_EVENT_CNT, 0u);
    (void)render_touch_bmp(st_touch.x, st_touch.y, st_touch.pressed);

    printf("============================================================\n");
    printf("  24_hdmi_evdev_touch: Interactive Lab Mode\n");
    printf("  Click/drag on HDMI Output (Touch: ON) -> /dev/input/event0\n");
    printf("============================================================\n");

    struct input_event ev;
    while (!g_stop) {
        struct pollfd pfd = { .fd = ev_fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&pfd, 1, 100);
        if (pr <= 0) continue;
        while (read(ev_fd, &ev, sizeof(ev)) == (ssize_t)sizeof(ev)) {
            if (ev.type == EV_ABS && ev.code == ABS_X) st_touch.x = ev.value;
            else if (ev.type == EV_ABS && ev.code == ABS_Y) st_touch.y = ev.value;
            else if (ev.type == EV_KEY && ev.code == BTN_TOUCH) st_touch.pressed = ev.value;
            else if (ev.type == EV_SYN && ev.code == SYN_REPORT) {
                st_touch.syn_count++;
                mmio_write(ctrl, REG_TOUCH_XY, ((uint32_t)st_touch.y << 16) | (uint32_t)st_touch.x);
                mmio_write(ctrl, REG_TOUCH_DOWN, (uint32_t)st_touch.pressed);
                mmio_write(ctrl, REG_EVENT_CNT, (uint32_t)st_touch.syn_count);
                (void)render_touch_bmp(st_touch.x, st_touch.y, st_touch.pressed);
                printf("[evdev] #%d pos=(%d,%d) pressed=%d\n", st_touch.syn_count, st_touch.x, st_touch.y, st_touch.pressed);
            }
        }
    }

    close(ev_fd);
    if (uart_fd >= 0) close(uart_fd);
    return 0;
}

int main(int argc, char **argv) {
    bool interactive = false;
    const char *env_i = getenv("VFPGA_INTERACTIVE");
    if (env_i && strcmp(env_i, "1") == 0) interactive = true;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--batch") == 0) interactive = false;
        if (strcmp(argv[i], "--interactive") == 0) interactive = true;
    }

    signal(SIGINT, handle_sig);
    signal(SIGTERM, handle_sig);

    int mem_fd = open("/dev/mem", O_RDWR | O_SYNC);
    if (mem_fd < 0) { perror("open(/dev/mem)"); return 1; }
    volatile uint32_t *ctrl = (volatile uint32_t *)mmap(NULL, CTRL_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, mem_fd, CTRL_BASE);
    if (ctrl == MAP_FAILED) { perror("mmap(ctrl)"); close(mem_fd); return 1; }

    int rc = interactive ? run_interactive_lab(ctrl) : run_batch_suite(ctrl);
    munmap((void *)ctrl, CTRL_SIZE);
    close(mem_fd);
    return rc;
}
