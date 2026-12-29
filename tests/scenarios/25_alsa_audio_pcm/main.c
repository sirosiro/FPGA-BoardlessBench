#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <sound/asound.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <termios.h>
#include <unistd.h>

#define ALSA_PCM_PATH   "/dev/snd/pcmC0D0p"
#define SAMPLE_RATE     48000u
#define CHANNELS        2u
#define PERIOD_FRAMES   512u
#define PI_F            3.14159265358979323846

#define GPIO_BASE       0x40004000u
#define GPIO_SIZE       0x1000u
#define CTRL_BASE       0x40007000u
#define CTRL_SIZE       0x1000u
#define REG_TONE_FREQ   0x00u
#define REG_XRUN_CNT    0x04u
#define REG_FRAMES_SENT 0x08u
#define REG_PLAY_STATE  0x0Cu

#define IMG_W           256
#define IMG_H           256
#define HDMI_BMP_PATH   "/tmp/hdmi_output.bmp"
#define HDMI_BMP_TMP    "/tmp/hdmi_output.bmp.tmp"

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

static void mask_set(struct snd_mask *m, unsigned int val) {
    memset(m, 0, sizeof(*m));
    m->bits[val / 32u] = (1u << (val % 32u));
}

static void interval_set(struct snd_interval *iv, unsigned int min_v, unsigned int max_v) {
    memset(iv, 0, sizeof(*iv));
    iv->min = min_v;
    iv->max = max_v;
    iv->integer = 1;
}

static void init_hw_params(struct snd_pcm_hw_params *hp, unsigned int rate, unsigned int ch,
                           snd_pcm_format_t fmt, unsigned int period_frames) {
    memset(hp, 0, sizeof(*hp));
    mask_set(&hp->masks[SNDRV_PCM_HW_PARAM_ACCESS - SNDRV_PCM_HW_PARAM_FIRST_MASK], SNDRV_PCM_ACCESS_RW_INTERLEAVED);
    mask_set(&hp->masks[SNDRV_PCM_HW_PARAM_FORMAT - SNDRV_PCM_HW_PARAM_FIRST_MASK], (unsigned int)fmt);
    mask_set(&hp->masks[SNDRV_PCM_HW_PARAM_SUBFORMAT - SNDRV_PCM_HW_PARAM_FIRST_MASK], SNDRV_PCM_SUBFORMAT_STD);
    interval_set(&hp->intervals[SNDRV_PCM_HW_PARAM_CHANNELS - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], ch, ch);
    interval_set(&hp->intervals[SNDRV_PCM_HW_PARAM_RATE - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], rate, rate);
    interval_set(&hp->intervals[SNDRV_PCM_HW_PARAM_PERIOD_SIZE - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], period_frames, period_frames);
}

static void gen_sine_block(int16_t *pcm, size_t frames, double freq_hz, double *phase, double gain) {
    double step = 2.0 * PI_F * freq_hz / (double)SAMPLE_RATE;
    for (size_t i = 0; i < frames; i++) {
        double s = sin(*phase) * gain * 18000.0;
        int16_t v = (int16_t)(s > 32767.0 ? 32767.0 : (s < -32768.0 ? -32768.0 : s));
        pcm[i * 2] = v;
        pcm[i * 2 + 1] = v;
        *phase += step;
        if (*phase >= 2.0 * PI_F) *phase -= 2.0 * PI_F;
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

static int render_wave_bmp(const int16_t *pcm, size_t frames, int xrun_alert) {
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
    if (fwrite(hdr, 1, sizeof(hdr), fp) != sizeof(hdr)) { fclose(fp); return -1; }

    int wy[IMG_W];
    for (int x = 0; x < IMG_W; x++) {
        size_t idx = (size_t)x * frames / IMG_W;
        int v = pcm[idx * 2];
        int y = 128 - (v * 96) / 32768;
        if (y < 8) y = 8;
        if (y > 247) y = 247;
        wy[x] = y;
    }

    uint8_t row[IMG_W * 3];
    for (int y = IMG_H - 1; y >= 0; y--) {
        for (int x = 0; x < IMG_W; x++) {
            uint8_t r = 14, g = 20, b = 30;
            if ((x & 31) == 0 || (y & 31) == 0) { r = 30; g = 42; b = 58; }
            if (y == 128) { r = 56; g = 72; b = 96; }
            int dy = abs(y - wy[x]);
            if (dy <= 1) {
                r = xrun_alert ? 248 : 52;
                g = xrun_alert ? 113 : 211;
                b = xrun_alert ? 113 : 153;
            }
            row[x * 3 + 0] = b;
            row[x * 3 + 1] = g;
            row[x * 3 + 2] = r;
        }
        if (fwrite(row, 1, row_bytes, fp) != row_bytes) { fclose(fp); return -1; }
    }
    fclose(fp);
    return rename(HDMI_BMP_TMP, HDMI_BMP_PATH);
}

static int run_batch_suite(volatile uint32_t *ctrl) {
    struct stat st;
    if (access(ALSA_PCM_PATH, W_OK) != 0 || stat(ALSA_PCM_PATH, &st) != 0 || !S_ISCHR(st.st_mode)) {
        fprintf(stderr, "[FAIL] Test 1: access/stat(%s) failed\n", ALSA_PCM_PATH);
        return 1;
    }
    printf("[PASS] Test 1: %s accessible and reported as char device\n", ALSA_PCM_PATH);

    int fd = open(ALSA_PCM_PATH, O_WRONLY | O_NONBLOCK);
    if (fd < 0) { perror("[FAIL] Test 2: open ALSA"); return 1; }

    int pver = 0;
    struct snd_pcm_info info;
    if (ioctl(fd, SNDRV_PCM_IOCTL_PVERSION, &pver) != 0 || pver != SNDRV_PCM_VERSION ||
        ioctl(fd, SNDRV_PCM_IOCTL_INFO, &info) != 0 || info.stream != SNDRV_PCM_STREAM_PLAYBACK) {
        fprintf(stderr, "[FAIL] Test 2: PVERSION/INFO failed (ver=0x%x)\n", pver);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 2: PVERSION=0x%x INFO='%s' (playback)\n", pver, info.name);

    struct snd_pcm_hw_params bad_hp;
    init_hw_params(&bad_hp, 44100u, CHANNELS, SNDRV_PCM_FORMAT_S16_LE, PERIOD_FRAMES);
    errno = 0;
    if (ioctl(fd, SNDRV_PCM_IOCTL_HW_PARAMS, &bad_hp) == 0 || errno != EINVAL) {
        fprintf(stderr, "[FAIL] Test 3: Expected EINVAL for unsupported rate 44100\n");
        close(fd);
        return 1;
    }
    struct snd_pcm_hw_params hp;
    init_hw_params(&hp, SAMPLE_RATE, CHANNELS, SNDRV_PCM_FORMAT_S16_LE, PERIOD_FRAMES);
    if (ioctl(fd, SNDRV_PCM_IOCTL_HW_PARAMS, &hp) != 0 || hp.rate_num != SAMPLE_RATE || hp.msbits != 16u) {
        fprintf(stderr, "[FAIL] Test 3: HW_PARAMS(48kHz/S16_LE/2ch) failed\n");
        close(fd);
        return 1;
    }
    printf("[PASS] Test 3: HW_PARAMS accepts 48kHz/S16_LE/2ch and rejects 44.1kHz (EINVAL)\n");

    struct snd_pcm_sw_params sp;
    memset(&sp, 0, sizeof(sp));
    sp.start_threshold = PERIOD_FRAMES;
    if (ioctl(fd, SNDRV_PCM_IOCTL_SW_PARAMS, &sp) != 0 ||
        ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) != 0) {
        fprintf(stderr, "[FAIL] Test 4: SW_PARAMS/PREPARE failed\n");
        close(fd);
        return 1;
    }
    printf("[PASS] Test 4: SW_PARAMS (start_threshold=%u) and PREPARE succeeded\n", PERIOD_FRAMES);

    int16_t pcm[PERIOD_FRAMES * CHANNELS];
    double phase = 0.0;
    gen_sine_block(pcm, PERIOD_FRAMES, 440.0, &phase, 0.8);
    struct snd_xferi xf = { .result = 0, .buf = pcm, .frames = PERIOD_FRAMES };
    if (ioctl(fd, SNDRV_PCM_IOCTL_WRITEI_FRAMES, &xf) != 0 || xf.result != (snd_pcm_sframes_t)PERIOD_FRAMES) {
        fprintf(stderr, "[FAIL] Test 5: WRITEI_FRAMES failed (res=%ld errno=%d)\n", (long)xf.result, errno);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 5: WRITEI_FRAMES transferred %u stereo frames (440Hz)\n", PERIOD_FRAMES);

    gen_sine_block(pcm, PERIOD_FRAMES, 440.0, &phase, 0.8);
    ssize_t wbytes = (ssize_t)sizeof(pcm);
    if (write(fd, pcm, (size_t)wbytes) != wbytes) {
        fprintf(stderr, "[FAIL] Test 6: write() streaming failed (errno=%d)\n", errno);
        close(fd);
        return 1;
    }
    printf("[PASS] Test 6: write() transferred %zd raw S16_LE bytes\n", wbytes);

    struct snd_pcm_status st_pcm;
    snd_pcm_sframes_t delay = 0;
    if (ioctl(fd, SNDRV_PCM_IOCTL_DELAY, &delay) != 0 ||
        ioctl(fd, SNDRV_PCM_IOCTL_STATUS, &st_pcm) != 0 ||
        st_pcm.state != SNDRV_PCM_STATE_RUNNING) {
        fprintf(stderr, "[FAIL] Test 7: Expected RUNNING state (got %d delay=%ld)\n", st_pcm.state, (long)delay);
        close(fd);
        return 1;
    }
    /* Wait > 21.3ms (1024 frames @ 48kHz) without feeding to trigger real XRUN */
    usleep(40000);
    errno = 0;
    ssize_t xr = write(fd, pcm, (size_t)wbytes);
    if (xr != -1 || errno != EPIPE) {
        fprintf(stderr, "[FAIL] Test 7: Expected XRUN (EPIPE) after underrun (ret=%zd errno=%d)\n", xr, errno);
        close(fd);
        return 1;
    }
    if (ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) != 0) {
        fprintf(stderr, "[FAIL] Test 7: PREPARE recovery after XRUN failed\n");
        close(fd);
        return 1;
    }
    printf("[PASS] Test 7: DELAY/STATUS RUNNING verified, XRUN (EPIPE) triggered and recovered\n");

    int fd2 = dup(fd);
    if (fd2 < 0 || ioctl(fd2, SNDRV_PCM_IOCTL_DRAIN) != 0 || ioctl(fd2, SNDRV_PCM_IOCTL_DROP) != 0) {
        fprintf(stderr, "[FAIL] Test 8: dup/DRAIN/DROP lifecycle failed\n");
        if (fd2 >= 0) close(fd2);
        close(fd);
        return 1;
    }
    mmio_write(ctrl, REG_TONE_FREQ, 440u);
    mmio_write(ctrl, REG_XRUN_CNT, 1u);
    mmio_write(ctrl, REG_FRAMES_SENT, PERIOD_FRAMES * 2u);
    mmio_write(ctrl, REG_PLAY_STATE, 0u);
    (void)render_wave_bmp(pcm, PERIOD_FRAMES, 0);
    close(fd2);
    close(fd);
    printf("[PASS] Test 8: dup()/DRAIN/DROP/close lifecycle + audio_ctrl0 updated (frames=%u)\n",
           mmio_read(ctrl, REG_FRAMES_SENT));
    printf("ALL 8 ALSA AUDIO PCM TESTS PASSED!\n");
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

static int run_interactive_lab(volatile uint32_t *gpio, volatile uint32_t *ctrl) {
    int uart_fd = setup_uart_console();
    int fd = open(ALSA_PCM_PATH, O_WRONLY | O_NONBLOCK);
    if (fd < 0) {
        perror("open(/dev/snd/pcmC0D0p)");
        if (uart_fd >= 0) close(uart_fd);
        return 1;
    }
    struct snd_pcm_hw_params hp;
    init_hw_params(&hp, SAMPLE_RATE, CHANNELS, SNDRV_PCM_FORMAT_S16_LE, PERIOD_FRAMES);
    if (ioctl(fd, SNDRV_PCM_IOCTL_HW_PARAMS, &hp) != 0 || ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) != 0) {
        fprintf(stderr, "Failed to configure ALSA PCM\n");
        close(fd);
        if (uart_fd >= 0) close(uart_fd);
        return 1;
    }

    printf("============================================================\n");
    printf("  25_alsa_audio_pcm: Interactive Lab Mode\n");
    printf("  Enable Audio: ON in HDMI Output to hear 48kHz PCM stream\n");
    printf("  GPIO B0: Switch 440Hz <-> 660Hz | GPIO B1: Pause (XRUN)\n");
    printf("============================================================\n");

    int16_t pcm[PERIOD_FRAMES * CHANNELS];
    double phase = 0.0;
    uint32_t total_frames = 0;
    uint32_t xruns = 0;
    uint32_t tick = 0;

    while (!g_stop) {
        uint32_t g = mmio_read(gpio, 0x00u);
        double freq = (g & (1u << 0)) ? 660.0 : 440.0;
        bool pause_feed = (g & (1u << 1)) != 0;

        if (!pause_feed) {
            /* Keep ~4 periods (42.7 ms) queued using DELAY to avoid spurious XRUNs */
            snd_pcm_sframes_t delay = 0;
            (void)ioctl(fd, SNDRV_PCM_IOCTL_DELAY, &delay);
            int writes = 0;
            while (delay < (snd_pcm_sframes_t)(PERIOD_FRAMES * 4u) && writes < 4) {
                gen_sine_block(pcm, PERIOD_FRAMES, freq, &phase, 0.45);
                ssize_t wr = write(fd, pcm, sizeof(pcm));
                if (wr < 0 && errno == EPIPE) {
                    xruns++;
                    (void)ioctl(fd, SNDRV_PCM_IOCTL_PREPARE);
                    delay = 0;
                    printf("[alsa] XRUN recovered (count=%u)\n", xruns);
                } else if (wr > 0) {
                    total_frames += PERIOD_FRAMES;
                    delay += (snd_pcm_sframes_t)PERIOD_FRAMES;
                } else {
                    break;
                }
                writes++;
            }
            mmio_write(ctrl, REG_TONE_FREQ, (uint32_t)freq);
            mmio_write(ctrl, REG_XRUN_CNT, xruns);
            mmio_write(ctrl, REG_FRAMES_SENT, total_frames);
            mmio_write(ctrl, REG_PLAY_STATE, 1u);
            if ((tick++ % 5u) == 0u) {
                (void)render_wave_bmp(pcm, PERIOD_FRAMES, 0);
            }
        } else {
            mmio_write(ctrl, REG_PLAY_STATE, 0u);
            if ((tick++ % 5u) == 0u) {
                memset(pcm, 0, sizeof(pcm));
                (void)render_wave_bmp(pcm, PERIOD_FRAMES, 1);
            }
        }
        usleep(10000);
    }

    (void)ioctl(fd, SNDRV_PCM_IOCTL_DROP);
    close(fd);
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
    volatile uint32_t *gpio = (volatile uint32_t *)mmap(NULL, GPIO_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, mem_fd, GPIO_BASE);
    volatile uint32_t *ctrl = (volatile uint32_t *)mmap(NULL, CTRL_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, mem_fd, CTRL_BASE);
    if (gpio == MAP_FAILED || ctrl == MAP_FAILED) {
        perror("mmap");
        close(mem_fd);
        return 1;
    }
    mmio_write(gpio, 0x04u, 0xFFFFFFFFu);

    int rc = interactive ? run_interactive_lab(gpio, ctrl) : run_batch_suite(ctrl);
    munmap((void *)gpio, GPIO_SIZE);
    munmap((void *)ctrl, CTRL_SIZE);
    close(mem_fd);
    return rc;
}
