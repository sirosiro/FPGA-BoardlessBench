/**
 * @file main.c
 * @intent:responsibility 単一 I2C バス上に接続された複数 I2C スレーブ（OLED, 7seg, EEPROM）への連続アクセスを検証する。
 * @intent:rationale      I2C バスのアドレスデコードおよび異なるデバイスアドレスへのマルチスレーブ調停をテストする。
 * @intent:pre-condition  I2C バス（/dev/i2c-1）配下に複数のスレーブノードが定義されていること。
 */

#include <stdio.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/ioctl.h>
#include <linux/i2c-dev.h>
#include <linux/i2c.h>
#include <string.h>
#include <errno.h>

#include "vfpga_device_config.h"

/**
 * 【解説: I2C通信関数】
 * Linuxでは、I2Cデバイスへのアクセスは標準的なファイル操作(open/ioctl)として抽象化されています。
 */
int read_from_bus(const char* path, unsigned char slave_addr) {
    // 【解説】 指定されたI2Cバス（例: /dev/i2c-0）をオープンします。
    int fd = open(path, O_RDWR);
    if (fd < 0) {
        perror("open");
        return -1;
    }

    unsigned char buf[1] = {0};
    struct i2c_msg msgs[1];
    struct i2c_rdwr_ioctl_data msgset[1];

    // 【解説: i2c_msg 構造体】
    // 1回の通信（メッセージ）の構成を定義します。
    msgs[0].addr = slave_addr;    // 通信対象のI2Cスレーブアドレス
    msgs[0].flags = I2C_M_RD;     // 通信方向のフラグ（I2C_M_RD は読み出し）
    msgs[0].len = 1;              // 読み出しバイト数
    msgs[0].buf = buf;            // データを格納するバッファへのポインタ

    // 【解説: i2c_rdwr_ioctl_data 構造体】
    // 複数の i2c_msg をまとめて実行するためのセットです。
    msgset[0].msgs = msgs;
    msgset[0].nmsgs = 1;          // メッセージの数

    // 【解説: I2C_RDWR ioctl】
    // LinuxカーネルのI2Cドライバに対して、定義したメッセージセットの実行を依頼します。
    // read/writeシステムコールを何度も呼ぶより効率的で、一連の通信を安全に実行できます。
    if (ioctl(fd, I2C_RDWR, &msgset) < 0) {
        perror("ioctl");
        close(fd);
        return -1;
    }

    close(fd);
    return buf[0];
}

int main() {
    printf("--- Multi-I2C Test Start ---\n");

    // 【解説】
    // 同一の slave_addr (0x50 と 0x36) に対して、異なるバスパス（/dev/i2c-0 と /dev/i2c-1）
    // を通じてアクセスすることで、物理的に異なる回路に接続されたデバイスを操作しています。
    
    int val1 = read_from_bus(FBB_DEV_PATH_I2C_0, 0x50);
    printf("[App] Bus 1 (0x50) returned: 0x%02X\n", val1);

    int val2 = read_from_bus(FBB_DEV_PATH_I2C_1, 0x36);
    printf("[App] Bus 2 (0x36) returned: 0x%02X\n", val2);

    if (val1 == 0x10 && val2 == 0x20) {
        printf("[App] SUCCESS: Multiple I2C buses identified correctly!\n");
    } else {
        printf("[App] FAILURE: Unexpected data (Expected 0x10 and 0x20)\n");
        return 1;
    }

    // Standard I2C_SLAVE + read() path verification
    int fd_slave = open(FBB_DEV_PATH_I2C_0, O_RDWR);
    if (fd_slave < 0) {
        perror("open I2C_0 failed");
        return 1;
    }
    unsigned char tmp = 0;
    errno = 0;
    if (read(fd_slave, &tmp, 1) != -1 || errno != EDESTADDRREQ) {
        printf("[App] FAILURE: Expected EDESTADDRREQ before I2C_SLAVE, got errno=%d\n", errno);
        close(fd_slave);
        return 1;
    }
    unsigned long funcs = 0;
    if (ioctl(fd_slave, I2C_FUNCS, &funcs) < 0 || !(funcs & I2C_FUNC_I2C)) {
        printf("[App] FAILURE: I2C_FUNCS check failed (funcs=0x%lx)\n", funcs);
        close(fd_slave);
        return 1;
    }
    if (ioctl(fd_slave, I2C_SLAVE, 0x50) < 0) {
        perror("ioctl I2C_SLAVE failed");
        close(fd_slave);
        return 1;
    }
    unsigned char slave_val = 0;
    if (read(fd_slave, &slave_val, 1) != 1 || slave_val != 0x10) {
        printf("[App] FAILURE: I2C_SLAVE read() mismatch (got 0x%02X, expected 0x10)\n", slave_val);
        close(fd_slave);
        return 1;
    }
    close(fd_slave);
    printf("[App] SUCCESS: I2C_SLAVE + read() returned 0x%02X!\n", slave_val);

    printf("--- Multi-I2C Test End ---\n");
    return 0;
}
