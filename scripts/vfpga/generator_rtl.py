"""
@file scripts/vfpga/generator_rtl.py
@intent:responsibility
    DTS モデル（BoardModel）を受け取り、RTL スケルトン（Verilog）、Verilator シミュレータラッパー（C++）、
    Web ダッシュボード用マニフェスト（board_manifest.json）、および Rust PAC（Peripheral Access Crate）を生成する。
@intent:rationale
    Single Source of Truth 原則に基づき、Verilog・C++ シミュレータ・Rust PAC・Web UI メタデータの全階層を
    DTS から 100% 自動同期させることで、異種言語・異種ドメイン間でのアドレス・ビット幅の食い違いを完全に防止する。
"""

import os
import sys
import json
from vfpga.models import BoardModel
from vfpga.generator_base import BaseGenerator, SystemConfigGenerator


class RTLGenerator(BaseGenerator):
    """
    @class RTLGenerator
    @intent:responsibility
        DTS のレジスタ定義から Verilog RTL トップモジュール（vfpga_top.v）のスケルトンを生成。
    @intent:rationale
        クロック同期、リセット解除、アドレスデコード、w_en/w_data 書き込み、r_data 読み出しロジックを
        DTS から自動生成し、RTL 設計者がカスタムロジックに集中できるようにする。
    """

    def generate(self, model: BoardModel):
        devs = model.get_uio_devices()
        if not devs:
            return """module vfpga_top (
    /* verilator lint_off UNUSED */
    input wire clk, input wire rst_n, input wire [31:0] addr, 
    input wire [31:0] w_data, input wire w_en, output reg [31:0] r_data
    /* verilator lint_on UNUSED */
);
    always @(*) r_data = 32'hdeadbeef;
endmodule"""
        # 全UIO/GPIOデバイスのレジスタを物理アドレス付きで集約
        all_regs = []
        for dev in devs:
            for r in dev.registers:
                phys_addr = dev.base_addr + int(r.offset, 0)
                all_regs.append((r.name, phys_addr))

        reg_ports = ",\n".join(["    output reg [31:0] %s" % name for name, _ in all_regs])
        reset_logic = "\n".join(["            %s <= 32'h0;" % name for name, _ in all_regs])
        write_cases = "\n".join(["                32'h%08x: %s <= w_data;" % (addr, name) for name, addr in all_regs])
        read_cases = "\n".join(["            32'h%08x: r_data = %s;" % (addr, name) for name, addr in all_regs])
        return """/* Auto-generated RTL Skeleton */
/* verilator lint_off UNUSED */
module vfpga_top (
    input wire clk,
    input wire rst_n,
    input wire [31:0] addr,
    input wire [31:0] w_data,
    input wire w_en,
    output reg [31:0] r_data,
    input wire [117:0] l_pins_i,
    /* verilator lint_on UNUSED */
    output wire [117:0] l_pins_o,
    output wire [117:0] l_pins_t%s
);
    // GPIO Pin Mapping Logic (Generic Placeholder)
    assign l_pins_o = 118'h0;
    assign l_pins_t = 118'hFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF; // All inputs by default

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            %s
        end else if (w_en) begin
            case (addr)
%s
                default: ;
            endcase
        end
    end
    always @(*) begin
        case (addr)
%s
            default: r_data = 32'h0;
        endcase
    end
endmodule
""" % (
            ("," + reg_ports) if reg_ports else "",
            reset_logic,
            write_cases,
            read_cases,
        )


class SimulatorGenerator(BaseGenerator):
    """
    @class SimulatorGenerator
    @intent:responsibility
        Verilator C++ シミュレータの駆動メインループ（main.cpp）を生成する。
    @intent:rationale
        共有メモリ（SHM）と Verilated RTL トップモジュール間の高速ポーリング同期、
        PL SPI ブリッジ通信、UIO 割り込みソケット通知、および VCD 波形ダンプを一括管理する。
    """

    def generate(self, model: BoardModel):
        devs = model.get_uio_devices()
        # 全UIO/GPIOデバイスのレジスタを物理アドレスで集約
        reg_defs = []
        plant_sync_reg_default = ""
        for dev in devs:
            extra = getattr(dev, "extra_props", None)
            if isinstance(extra, dict) and not plant_sync_reg_default:
                raw_sync = extra.get("fbb,plant-sync-reg")
                if raw_sync:
                    plant_sync_reg_default = str(raw_sync).strip().strip('"')
            for r in dev.registers:
                phys_addr = dev.base_addr + int(r.offset, 0)
                is_wo = 1 if getattr(r, "direction", "RW") == "WO" else 0
                reg_defs.append('    { .name="%s", .addr=0x%08x, .is_wo=%d }' % (r.name, phys_addr, is_wo))

        # SHMベースアドレス (最小のデバイスベースアドレス)
        min_base = min(d.base_addr for d in devs) if devs else 0

        # Valid SHM address ranges and Simple-Mode DMA controller definitions
        mem_ranges = [
            "    { 0x%08xu, 0x%08xu }" % (d.base_addr, getattr(d, "size", 0))
            for d in devs
            if getattr(d, "size", 0) > 0
        ]
        if not mem_ranges:
            mem_ranges = ["    { 0u, 0u }"]

        udmabuf_defs = []
        for d in model.get_udmabuf_devices():
            if getattr(d, "size", 0) > 0:
                u_name = os.path.basename(d.path) if d.path else d.name
                udmabuf_defs.append('    { 0x%08xu, 0x%08xu, "%s" }' % (d.base_addr, d.size, u_name))
        num_udmabuf_regions = len(udmabuf_defs)
        if not udmabuf_defs:
            udmabuf_defs = ['    { 0u, 0u, "" }']

        dma_ctrl_defs = []
        axis_dma_ctrl_defs = []
        for route_idx, dev in enumerate(devs):
            if dev.type != "dma":
                continue
            compat = str(getattr(dev, "extra_props", {}).get("compatible", "")).lower()
            reg_map = {r.name.upper(): int(r.offset, 0) for r in dev.registers}
            if "axi-dma" in compat and "axi-cdma" not in compat:
                mm2s_cr = (dev.base_addr - min_base + reg_map.get("MM2S_DMACR", 0x00)) // 4
                mm2s_sr = (dev.base_addr - min_base + reg_map.get("MM2S_DMASR", 0x04)) // 4
                mm2s_sa = (dev.base_addr - min_base + reg_map.get("MM2S_SA", 0x18)) // 4
                mm2s_len = (dev.base_addr - min_base + reg_map.get("MM2S_LENGTH", 0x28)) // 4
                s2mm_cr = (dev.base_addr - min_base + reg_map.get("S2MM_DMACR", 0x30)) // 4
                s2mm_sr = (dev.base_addr - min_base + reg_map.get("S2MM_DMASR", 0x34)) // 4
                s2mm_da = (dev.base_addr - min_base + reg_map.get("S2MM_DA", 0x48)) // 4
                s2mm_len = (dev.base_addr - min_base + reg_map.get("S2MM_LENGTH", 0x58)) // 4
                axis_dma_ctrl_defs.append(
                    "    { %d, %d, %d, %d, %d, %d, %d, %d, %d }"
                    % (route_idx, mm2s_cr, mm2s_sr, mm2s_sa, mm2s_len, s2mm_cr, s2mm_sr, s2mm_da, s2mm_len)
                )
            else:
                cr_off = (dev.base_addr - min_base + reg_map.get("CDMACR", reg_map.get("CR", 0x00))) // 4
                sr_off = (dev.base_addr - min_base + reg_map.get("CDMASR", reg_map.get("SR", 0x04))) // 4
                sa_off = (dev.base_addr - min_base + reg_map.get("SA", 0x18)) // 4
                da_off = (dev.base_addr - min_base + reg_map.get("DA", 0x20)) // 4
                btt_off = (dev.base_addr - min_base + reg_map.get("BTT", 0x28)) // 4
                dma_ctrl_defs.append(
                    "    { %d, %d, %d, %d, %d, %d }" % (route_idx, cr_off, sr_off, sa_off, da_off, btt_off)
                )
        num_dma_ctrls = len(dma_ctrl_defs)
        if not dma_ctrl_defs:
            dma_ctrl_defs = ["    { -1, 0, 0, 0, 0, 0 }"]
        num_axis_dma_ctrls = len(axis_dma_ctrl_defs)
        if not axis_dma_ctrl_defs:
            axis_dma_ctrl_defs = ["    { -1, 0, 0, 0, 0, 0, 0, 0, 0 }"]

        return """
#include <stdio.h>
#include <iostream>
#include <verilated.h>
#include "Vvfpga_top.h"
#include <sys/mman.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdint.h>
#include <string.h>
#include <signal.h>
#include <verilated_vcd_c.h>
#include "vfpga_system_config.h"
#include "sim_traits.h"
#include <sys/socket.h>
#include <sys/un.h>
#include <errno.h>
#include <deque>
#include <stdlib.h>
#include <sys/time.h>
#include <sys/stat.h>
#include <time.h>
#include <sys/time.h>

double sc_time_stamp() { return 0; }

class PlSpiBridge {
private:
    int sock_fd = -1;
    std::string socket_path;
    bool connected = false;

    uint8_t last_sclk = 0;
    uint8_t last_cs = 1;
    uint8_t bit_count = 0;
    uint8_t tx_shift_reg = 0;
    uint8_t rx_shift_reg = 0;
    std::vector<uint8_t> accumulated_tx;
    uint8_t last_rx_buf[3] = {0};

public:
    PlSpiBridge(const std::string& path) : socket_path(path) {}
    ~PlSpiBridge() { close_socket(); }

    void connect_socket() {
        if (connected) return;
        if (socket_path.empty()) return;
        
        sock_fd = socket(AF_UNIX, SOCK_STREAM, 0);
        if (sock_fd < 0) return;

        struct sockaddr_un addr;
        memset(&addr, 0, sizeof(addr));
        addr.sun_family = AF_UNIX;
        strncpy(addr.sun_path, socket_path.c_str(), sizeof(addr.sun_path)-1);

        int ret = -1;
        for (int i = 0; i < 20; i++) { // 最大2秒間リトライ
            ret = connect(sock_fd, (struct sockaddr*)&addr, sizeof(addr));
            if (ret == 0) break;
            usleep(100000); // 100ms 待機
        }

        if (ret == 0) {
            connected = true;
        } else {
            close(sock_fd);
            sock_fd = -1;
        }
    }

    void close_socket() {
        if (sock_fd >= 0) {
            close(sock_fd);
            sock_fd = -1;
        }
        connected = false;
    }

    template <typename T>
    void tick(T* top) {
        if constexpr (has_pl_spi_sclk<T>::value && has_pl_spi_mosi<T>::value && 
                      has_pl_spi_cs_n<T>::value && has_pl_spi_miso<T>::value) {
            
            uint8_t cs = top->pl_spi_cs_n;
            uint8_t sclk = top->pl_spi_sclk;
            uint8_t mosi = top->pl_spi_mosi;

             if (cs && !last_cs) {
                bit_count = 0;
                tx_shift_reg = 0;
            }

            if (!cs) {
                if (last_cs) {
                    // CSのアサート（立ち下がり）時に、前回のトランザクション(4バイト以上)が残っていればクリア
                    if (accumulated_tx.size() >= 4) {
                        accumulated_tx.clear();
                    }
                    // 最初のビット(ビット7)をアサート直後にピンに出力しておく
                    top->pl_spi_miso = (rx_shift_reg >> 7) & 0x1;
                    rx_shift_reg <<= 1;
                }
                if (!connected) connect_socket();
                
                // 立ち上がりで MOSI サンプリング
                if (sclk && !last_sclk) {
                    tx_shift_reg = (tx_shift_reg << 1) | (mosi & 0x1);
                    bit_count++;

                    if (bit_count == 8) {
                        accumulated_tx.push_back(tx_shift_reg);
                        uint8_t resp = 0xFF;
                        size_t total = accumulated_tx.size();
                        
                        if (total <= 3) {
                            if (connected) {
                                uint16_t len = 3;
                                uint8_t tx_buf[3] = {0};
                                for (size_t i = 0; i < 3; ++i) {
                                    if (i < total) {
                                        tx_buf[i] = accumulated_tx[i];
                                    }
                                }
                                
                                send(sock_fd, &len, sizeof(len), 0);
                                send(sock_fd, tx_buf, 3, 0);
                                
                                int n = recv(sock_fd, last_rx_buf, 3, MSG_WAITALL);
                                if (n > 0) {
                                    resp = last_rx_buf[total - 1];
                                } else {
                                    close_socket();
                                }
                            }
                        } else {
                            // 4バイト目以降はソケット通信せず、前回の応答バッファから現在完了したバイトインデックスに相当する応答（通常は下位8ビット = last_rx_buf[2]）を再利用
                            size_t target_idx = (total - 1);
                            if (target_idx < 3) {
                                resp = last_rx_buf[target_idx];
                            } else {
                                resp = last_rx_buf[2]; // 3バイト目の応答でフォールバック
                            }
                        }
                        
                        rx_shift_reg = resp;
                        bit_count = 0;
                        tx_shift_reg = 0;
                    }
                }
                
                // 立ち下がりで MISO 更新
                if (!sclk && last_sclk) {
                    top->pl_spi_miso = (rx_shift_reg >> 7) & 0x1;
                    rx_shift_reg <<= 1;
                }
            }

            last_sclk = sclk;
            last_cs = cs;
        }
    }
};

#define SHM_BASE_ADDR 0x%08xU
#define FBB_DEFAULT_PLANT_SYNC_REG "%s"

struct AxiReadTx {
    uint32_t addr;
    uint32_t data;
    uint64_t respond_at_cycle;
};

struct FbbChaosPrng {
    int enabled = 0;
    uint64_t seed = 0;
    uint64_t s[2] = { 0x123456789ABCDEF0ULL, 0x0FEDCBA987654321ULL };
    double rate = 0.10;

    static inline uint64_t splitmix64(uint64_t *state) {
        uint64_t z = (*state += 0x9e3779b97f4a7c15ULL);
        z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
        z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
        return z ^ (z >> 31);
    }

    inline uint64_t next() {
        uint64_t x = s[0];
        uint64_t const y = s[1];
        s[0] = y;
        x ^= x << 23;
        s[1] = x ^ y ^ (x >> 17) ^ (y >> 26);
        return s[1] + y;
    }

    inline bool should_inject() {
        if (!enabled || rate <= 0.0) return false;
        if (rate >= 1.0) { next(); return true; }
        uint64_t threshold = (uint64_t)(rate * (double)0xFFFFFFFFFFFFFFFFULL);
        return next() < threshold;
    }

    void init(const char* target_a, const char* target_b, uint64_t seed_salt = 0ULL) {
        const char* mode_env = getenv("FBB_CHAOS_MODE");
        if (!mode_env || (strcmp(mode_env, "1") != 0 && strcasecmp(mode_env, "true") != 0 && strcasecmp(mode_env, "on") != 0)) {
            enabled = 0;
            return;
        }
        const char* targets_env = getenv("FBB_CHAOS_TARGETS");
        if (targets_env && strlen(targets_env) > 0) {
            bool matched = (strcasestr(targets_env, "all") != nullptr) ||
                           (target_a && strcasestr(targets_env, target_a) != nullptr) ||
                           (target_b && strcasestr(targets_env, target_b) != nullptr);
            if (!matched) {
                enabled = 0;
                return;
            }
        }
        enabled = 1;

        const char* seed_env = getenv("FBB_CHAOS_SEED");
        if (seed_env && strlen(seed_env) > 0) {
            seed = (uint64_t)strtoull(seed_env, NULL, 0);
        } else {
            seed = (uint64_t)time(NULL) ^ ((uint64_t)getpid() << 16);
        }

        uint64_t sm = seed ^ seed_salt;
        s[0] = splitmix64(&sm);
        s[1] = splitmix64(&sm);
        if (s[0] == 0 && s[1] == 0) {
            s[0] = 0x12345678ULL;
            s[1] = 0x87654321ULL;
        }

        const char* rate_env = getenv("FBB_CHAOS_RATE");
        if (rate_env && strlen(rate_env) > 0) {
            double r = atof(rate_env);
            if (r > 1.0) r /= 100.0;
            if (r >= 0.0 && r <= 1.0) rate = r;
        }
    }
};

class AxiStallEngine {
private:
    std::deque<AxiReadTx> pipeline;
    const size_t MAX_OUTSTANDING = 8;
    FbbChaosPrng prng;
    uint64_t stall_min = 8;
    uint64_t stall_max = 32;
    uint64_t total_stalls = 0;
    uint64_t total_stall_cycles = 0;
    uint64_t last_log_cycle = 0;

public:
    void init() {
        prng.init("axi_stall", "stall", 0ULL);
        if (!prng.enabled) return;

        const char* s_min = getenv("FBB_CHAOS_STALL_MIN");
        if (s_min && strlen(s_min) > 0) {
            stall_min = strtoull(s_min, NULL, 0);
            if (stall_min < 1) stall_min = 1;
        }

        const char* s_max = getenv("FBB_CHAOS_STALL_MAX");
        if (s_max && strlen(s_max) > 0) {
            stall_max = strtoull(s_max, NULL, 0);
            if (stall_max < stall_min) stall_max = stall_min;
        }

        printf("[F-BB CHAOS] AxiStallEngine initialized: Seed=%%llu, Rate=%%.1f%%%%, Stall=[%%llu, %%llu] cycles\\n",
               (unsigned long long)prng.seed, prng.rate * 100.0, (unsigned long long)stall_min, (unsigned long long)stall_max);
        fflush(stdout);
    }

    template <typename T>
    inline void pre_clock(T* top, uint64_t current_cycle) {
        if constexpr (has_m_axi_arready<T>::value && has_m_axi_rvalid<T>::value && has_m_axi_rdata<T>::value) {
            top->m_axi_arready = (pipeline.size() < MAX_OUTSTANDING) ? 1 : 0;
            if (!pipeline.empty() && current_cycle >= pipeline.front().respond_at_cycle) {
                top->m_axi_rvalid = 1;
                top->m_axi_rdata  = pipeline.front().data;
            } else {
                top->m_axi_rvalid = 0;
            }
        }
    }

    template <typename T>
    inline void post_clock(T* top, volatile uint32_t* shm, uint32_t shm_size, uint64_t current_cycle) {
        if constexpr (has_m_axi_arvalid<T>::value && has_m_axi_arready<T>::value &&
                      has_m_axi_rvalid<T>::value && has_m_axi_rready<T>::value &&
                      has_m_axi_araddr<T>::value && has_m_axi_rdata<T>::value) {
            // Handshake 1: Read address accepted
            if (top->m_axi_arvalid && top->m_axi_arready) {
                uint64_t delay = 1;
                if (__builtin_expect(prng.enabled, 0)) {
                    if (prng.should_inject()) {
                        uint64_t span = (stall_max >= stall_min) ? (stall_max - stall_min + 1) : 1;
                        delay = stall_min + (prng.next() %% span);
                        total_stalls++;
                        total_stall_cycles += delay;
                        if (current_cycle - last_log_cycle > 100) {
                            last_log_cycle = current_cycle;
                            FILE* lf = fopen("/tmp/fbb_chaos_injection.log", "a");
                            if (lf) {
                                fprintf(lf, "[ts_cycle=%%llu] [CHAOS_AXI_STALL] seed=%%llu stall_cycles=%%llu addr=0x%%08X\\n",
                                        (unsigned long long)current_cycle, (unsigned long long)prng.seed,
                                        (unsigned long long)delay, (uint32_t)top->m_axi_araddr);
                                fclose(lf);
                            }
                        }
                    }
                }
                uint32_t addr = top->m_axi_araddr;
                uint32_t off = 0;
                if (addr >= SHM_BASE_ADDR && addr < SHM_BASE_ADDR + shm_size) {
                    off = (addr - SHM_BASE_ADDR) / 4;
                } else if (addr < shm_size) {
                    off = addr / 4;
                } else {
                    off = (addr / 4) %% (shm_size / 4);
                }
                uint32_t rdata = shm[off];
                pipeline.push_back({ addr, rdata, current_cycle + delay });
            }

            // Handshake 2: Read data accepted by master
            if (top->m_axi_rvalid && top->m_axi_rready) {
                if (!pipeline.empty() && current_cycle >= pipeline.front().respond_at_cycle) {
                    pipeline.pop_front();
                }
            }
        }
    }
};

#define FBB_PLANT_MAGIC   0x46425031u /* 'FBP1' */
#define FBB_PLANT_VERSION 1u

#pragma pack(push, 1)
struct FbbPlantStepReq {
    uint32_t magic;
    uint32_t version;
    uint32_t clock_cycles;
    uint32_t step_seq;
    uint16_t pwm_high_counts[32];
    uint32_t out_words[16];
};

struct FbbPlantStepResp {
    uint32_t magic;
    uint32_t version;
    uint32_t status;
    uint32_t reserved;
    uint32_t in_words[32];
};
#pragma pack(pop)

class FbbPlantBridge {
private:
    int sock_fd = -1;
    std::string socket_path;
    bool connected = false;
    uint32_t step_cycles = 256;
    uint32_t step_seq = 0;
    bool realtime = true;
    long step_us = 10000;
    struct timespec next_step_ts = {0, 0};
    struct timespec last_conn_attempt = {0, 0};
    bool pacing_init = false;
    FbbChaosPrng plant_chaos;
    uint32_t last_bitflip_log_step = 0;

    static bool send_all(int fd, const void* buf, size_t len) {
        const uint8_t* p = (const uint8_t*)buf;
        size_t sent = 0;
        while (sent < len) {
            ssize_t n = send(fd, p + sent, len - sent, MSG_NOSIGNAL);
            if (n < 0) {
                if (errno == EINTR) continue;
                return false;
            }
            if (n == 0) return false;
            sent += (size_t)n;
        }
        return true;
    }

    static bool recv_all(int fd, void* buf, size_t len) {
        uint8_t* p = (uint8_t*)buf;
        size_t recvd = 0;
        while (recvd < len) {
            ssize_t n = recv(fd, p + recvd, len - recvd, MSG_WAITALL);
            if (n < 0) {
                if (errno == EINTR) continue;
                return false;
            }
            if (n == 0) return false;
            recvd += (size_t)n;
        }
        return true;
    }

    void close_socket() {
        if (sock_fd >= 0) {
            close(sock_fd);
            sock_fd = -1;
        }
        connected = false;
    }

    void try_connect() {
        if (connected || socket_path.empty()) return;
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        long long elapsed_ms = (long long)(now.tv_sec - last_conn_attempt.tv_sec) * 1000LL +
                               (long long)(now.tv_nsec - last_conn_attempt.tv_nsec) / 1000000LL;
        if (last_conn_attempt.tv_sec != 0 && elapsed_ms < 20) return;
        last_conn_attempt = now;

        sock_fd = socket(AF_UNIX, SOCK_STREAM, 0);
        if (sock_fd < 0) return;

        struct sockaddr_un addr;
        memset(&addr, 0, sizeof(addr));
        addr.sun_family = AF_UNIX;
        strncpy(addr.sun_path, socket_path.c_str(), sizeof(addr.sun_path) - 1);

        if (connect(sock_fd, (struct sockaddr*)&addr, sizeof(addr)) == 0) {
            connected = true;
            printf("[FbbPlantBridge] Connected to physical plant socket: %%s\\n", socket_path.c_str());
            fflush(stdout);
        } else {
            close(sock_fd);
            sock_fd = -1;
        }
    }

    void pace_realtime() {
        if (!realtime) return;
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        if (!pacing_init) {
            next_step_ts = now;
            pacing_init = true;
        }
        next_step_ts.tv_nsec += step_us * 1000L;
        while (next_step_ts.tv_nsec >= 1000000000L) {
            next_step_ts.tv_sec += 1;
            next_step_ts.tv_nsec -= 1000000000L;
        }
        long long diff_ns = (long long)(next_step_ts.tv_sec - now.tv_sec) * 1000000000LL +
                            (long long)(next_step_ts.tv_nsec - now.tv_nsec);
        if (diff_ns > 0) {
            clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next_step_ts, nullptr);
        } else {
            next_step_ts = now;
        }
    }

public:
    template <typename T>
    static constexpr bool is_plant_enabled() {
        return has_plant_pwm_o<T>::value && has_plant_out_bus<T>::value && has_plant_in_bus<T>::value;
    }

    void pace() {
        pace_realtime();
    }
    void maybe_inject_plant_bitflip(FbbPlantStepResp& resp) {
        if (!__builtin_expect(plant_chaos.enabled, 0) || !plant_chaos.should_inject()) return;
        int active_words[32];
        int n_active = 0;
        for (int w = 0; w < 32; w++) {
            if (resp.in_words[w] != 0u) active_words[n_active++] = w;
        }
        int target_w = (n_active > 0)
            ? active_words[plant_chaos.next() %% (uint64_t)n_active]
            : (int)(plant_chaos.next() %% 32);
        uint32_t bit_idx = (uint32_t)(plant_chaos.next() %% 32);
        uint32_t old_val = resp.in_words[target_w];
        uint32_t new_val = old_val ^ (1u << bit_idx);
        resp.in_words[target_w] = new_val;

        if (last_bitflip_log_step == 0 || step_seq - last_bitflip_log_step >= 5) {
            last_bitflip_log_step = step_seq;
            FILE* lf = fopen("/tmp/fbb_chaos_injection.log", "a");
            if (lf) {
                fprintf(lf, "[ts_step=%%u] [CHAOS_PLANT_BITFLIP] seed=%%llu word=%%d bit=%%u old=0x%%08X new=0x%%08X\\n",
                        step_seq, (unsigned long long)plant_chaos.seed, target_w, bit_idx, old_val, new_val);
                fclose(lf);
            }
        }
    }

    FbbPlantBridge() {
        const char* env_sock = getenv("FBB_PLANT_SOCK");
        socket_path = (env_sock && env_sock[0] != '\\0') ? env_sock : "/tmp/fbb_plant_io.sock";
        const char* env_cycles = getenv("FBB_PLANT_STEP_CYCLES");
        if (env_cycles) {
            long val = atol(env_cycles);
            if (val >= 1 && val <= 65535) step_cycles = (uint32_t)val;
        }
        const char* env_rt = getenv("FBB_PLANT_REALTIME");
        if (env_rt && strcmp(env_rt, "0") == 0) realtime = false;
        const char* env_us = getenv("FBB_PLANT_STEP_US");
        if (env_us) {
            long val = atol(env_us);
            if (val > 0) step_us = val;
        }
        plant_chaos.init("plant_bitflip", "plant", 0x9E3779B97F4A7C15ULL);
        if (plant_chaos.enabled) {
            printf("[F-BB CHAOS] FbbPlantBridge Bit-Flip initialized: Seed=%%llu, Rate=%%.1f%%%%\\n",
                   (unsigned long long)plant_chaos.seed, plant_chaos.rate * 100.0);
            fflush(stdout);
        }
    }
    ~FbbPlantBridge() { close_socket(); }

    template <typename T>
    bool step(T* top, volatile uint32_t* shm, size_t shm_size, uint64_t& sim_cycle,
              AxiStallEngine& axi_engine, VerilatedVcdC* m_trace, uint64_t& vtime) {
        if constexpr (has_plant_pwm_o<T>::value && has_plant_out_bus<T>::value && has_plant_in_bus<T>::value) {
            uint16_t pwm_counts[32] = {0};
            for (uint32_t c = 0; c < step_cycles; c++) {
                sim_cycle++;
                axi_engine.pre_clock(top, sim_cycle);
                if constexpr (has_clk<T>::value) {
                    top->clk = 1;
                    top->eval();
                    uint32_t pwm = (uint32_t)top->plant_pwm_o;
                    for (int b = 0; b < 32; b++) {
                        if ((pwm >> b) & 1u) pwm_counts[b]++;
                    }
                    axi_engine.post_clock(top, shm, shm_size, sim_cycle);
                    top->clk = 0;
                    top->eval();
                } else {
                    top->eval();
                }
                if (m_trace && (vtime < 4096 || (c == step_cycles - 1))) {
                    m_trace->dump(vtime++);
                }
            }

            if (!connected) try_connect();
            if (connected) {
                FbbPlantStepReq req;
                memset(&req, 0, sizeof(req));
                req.magic = FBB_PLANT_MAGIC;
                req.version = FBB_PLANT_VERSION;
                req.clock_cycles = step_cycles;
                req.step_seq = ++step_seq;
                memcpy(req.pwm_high_counts, pwm_counts, sizeof(pwm_counts));
                for (int w = 0; w < 16; w++) {
                    req.out_words[w] = top->plant_out_bus[w];
                }

                FbbPlantStepResp resp;
                if (send_all(sock_fd, &req, sizeof(req)) && recv_all(sock_fd, &resp, sizeof(resp))) {
                    if (resp.magic == FBB_PLANT_MAGIC && resp.version == FBB_PLANT_VERSION) {
                        maybe_inject_plant_bitflip(resp);
                        for (int w = 0; w < 32; w++) {
                            top->plant_in_bus[w] = resp.in_words[w];
                        }
                        top->eval();
                    }
                } else {
                    close_socket();
                }
            }
            return true;
        } else {
            return false;
        }
    }
};

VerilatedVcdC* volatile_trace = nullptr;

void handle_sigterm(int sig) {
    if (volatile_trace) {
        volatile_trace->close();
    }
    _exit(sig);
}

struct RegMeta { const char* name; uint32_t addr; uint8_t is_wo; };
static RegMeta registers[] = { %s };
static const int NUM_REGISTERS = %d;

struct ShmMemRange { uint32_t base; uint32_t size; };
static ShmMemRange shm_mem_ranges[] = {
%s
};

struct UdmabufRegion { uint32_t base; uint32_t size; const char* name; };
#define FBB_NUM_UDMABUF_REGIONS %d
static UdmabufRegion udmabuf_regions[] = {
%s
};

static bool udmabuf_cache_check_enabled() {
    const char* env = getenv("FBB_UDMABUF_CACHE_CHECK");
    if (!env || env[0] == '\\0') return true;
    return !(strcmp(env, "0") == 0 || strcasecmp(env, "false") == 0 || strcasecmp(env, "off") == 0);
}

static const UdmabufRegion* udmabuf_find_region(uint32_t addr, uint32_t len) {
#if FBB_NUM_UDMABUF_REGIONS > 0
    if (len == 0) return nullptr;
    uint64_t end = (uint64_t)addr + (uint64_t)len;
    for (int i = 0; i < FBB_NUM_UDMABUF_REGIONS; i++) {
        if (udmabuf_regions[i].size == 0) continue;
        uint64_t r_start = udmabuf_regions[i].base;
        uint64_t r_end = r_start + udmabuf_regions[i].size;
        if ((uint64_t)addr >= r_start && end <= r_end) {
            return &udmabuf_regions[i];
        }
    }
#else
    (void)addr; (void)len;
#endif
    return nullptr;
}

static uint64_t udmabuf_read_u64_file(const char* path, uint64_t def_val) {
    FILE* f = fopen(path, "r");
    if (!f) return def_val;
    char buf[64];
    uint64_t val = def_val;
    if (fgets(buf, sizeof(buf), f)) {
        char* endp = nullptr;
        unsigned long long parsed = strtoull(buf, &endp, 0);
        if (endp != buf) val = (uint64_t)parsed;
    }
    fclose(f);
    return val;
}

static void udmabuf_write_str_file(const char* path, const char* s) {
    FILE* f = fopen(path, "w");
    if (!f) return;
    fputs(s, f);
    fclose(f);
}

static void udmabuf_log_violation(const char* dev_name, const char* op, const char* reason,
                                  uint32_t addr, uint32_t len, const char* detail) {
    struct timeval tv;
    gettimeofday(&tv, nullptr);
    unsigned long long ts_ms = (unsigned long long)tv.tv_sec * 1000ULL + (tv.tv_usec / 1000);
    fprintf(stderr,
            "\\033[1;33m[F-BB UDMABUF CACHE VIOLATION] dev=%%s op=%%s reason=%%s addr=0x%%08X len=%%u %%s\\033[0m\\n",
            dev_name, op, reason, addr, len, detail ? detail : "");
    FILE* vf = fopen("/tmp/fbb_protocol_violations.log", "a");
    if (vf) {
        fprintf(vf, "[ts=%%llu] [UDMABUF_CACHE_VIOLATION] dev=%%s op=%%s reason=%%s addr=0x%%08X len=%%u %%s\\n",
                ts_ms, dev_name, op, reason, addr, len, detail ? detail : "");
        fclose(vf);
    }
}

static bool udmabuf_is_coherent_or_osync(const char* dev_name) {
    char p[256];
    snprintf(p, sizeof(p), "/tmp/fbb_udmabuf_state/%%s.osync", dev_name);
    if (udmabuf_read_u64_file(p, 0) != 0) return true;
    snprintf(p, sizeof(p), "/tmp/fbb/sys/class/u-dma-buf/%%s/dma_coherent", dev_name);
    if (udmabuf_read_u64_file(p, 0) != 0) return true;
    return false;
}

static void udmabuf_on_dma_read(uint32_t sa, uint32_t len) {
    const UdmabufRegion* reg = udmabuf_find_region(sa, len);
    if (!reg) return;
    char p_trig[256], p_off[256], p_sz[256], p_dir[256];
    snprintf(p_trig, sizeof(p_trig), "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_for_device", reg->name);
    if (!udmabuf_cache_check_enabled() || udmabuf_is_coherent_or_osync(reg->name)) {
        udmabuf_write_str_file(p_trig, "0\\n");
        return;
    }
    snprintf(p_off, sizeof(p_off), "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_offset", reg->name);
    snprintf(p_sz,  sizeof(p_sz),  "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_size", reg->name);
    snprintf(p_dir, sizeof(p_dir), "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_direction", reg->name);

    uint64_t trig = udmabuf_read_u64_file(p_trig, 0);
    uint64_t s_off = udmabuf_read_u64_file(p_off, 0);
    uint64_t s_sz  = udmabuf_read_u64_file(p_sz, reg->size);
    uint64_t s_dir = udmabuf_read_u64_file(p_dir, 0);
    uint64_t rel_off = (uint64_t)(sa - reg->base);
    char extra[160];

    if (trig == 0) {
        udmabuf_log_violation(reg->name, "DMA_READ", "missing_sync_for_device", sa, len, "hint=write_1_to_sync_for_device_before_dma");
    } else if (s_dir != 0 && s_dir != 1) {
        snprintf(extra, sizeof(extra), "sync_direction=%%llu expected=0_or_1", (unsigned long long)s_dir);
        udmabuf_log_violation(reg->name, "DMA_READ", "wrong_direction", sa, len, extra);
    } else if (s_sz == 0 || s_off > reg->size || s_sz > (uint64_t)reg->size - s_off) {
        snprintf(extra, sizeof(extra), "sync_offset=%%llu sync_size=%%llu buf_size=%%u", (unsigned long long)s_off, (unsigned long long)s_sz, reg->size);
        udmabuf_log_violation(reg->name, "DMA_READ", "sync_range_overflow", sa, len, extra);
    } else if (rel_off < s_off || (rel_off + len) > (s_off + s_sz)) {
        snprintf(extra, sizeof(extra), "req=[%%llu..%%llu) synced=[%%llu..%%llu)",
                 (unsigned long long)rel_off, (unsigned long long)(rel_off + len),
                 (unsigned long long)s_off, (unsigned long long)(s_off + s_sz));
        udmabuf_log_violation(reg->name, "DMA_READ", "range_not_covered", sa, len, extra);
    }
    udmabuf_write_str_file(p_trig, "0\\n");
}

static void udmabuf_on_dma_write(uint32_t da, uint32_t len) {
    const UdmabufRegion* reg = udmabuf_find_region(da, len);
    if (!reg) return;
    if (!udmabuf_cache_check_enabled() || udmabuf_is_coherent_or_osync(reg->name)) {
        return;
    }
    mkdir("/tmp/fbb_udmabuf_state", 0777);
    char p_state[256], p_cpu[256], p_off[256], p_sz[256], p_dir[256];
    snprintf(p_state, sizeof(p_state), "/tmp/fbb_udmabuf_state/%%s.dma_write", reg->name);
    snprintf(p_cpu,   sizeof(p_cpu),   "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_for_cpu", reg->name);
    snprintf(p_off,   sizeof(p_off),   "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_offset", reg->name);
    snprintf(p_sz,    sizeof(p_sz),    "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_size", reg->name);
    snprintf(p_dir,   sizeof(p_dir),   "/tmp/fbb/sys/class/u-dma-buf/%%s/sync_direction", reg->name);

    unsigned long long pending = 0, prev_off = 0, prev_len = 0;
    FILE* sf = fopen(p_state, "r");
    if (sf) {
        (void)fscanf(sf, "%%llu %%llu %%llu", &pending, &prev_off, &prev_len);
        fclose(sf);
    }
    if (pending != 0) {
        uint64_t cpu_trig = udmabuf_read_u64_file(p_cpu, 0);
        if (cpu_trig == 0) {
            udmabuf_log_violation(reg->name, "DMA_WRITE", "missing_sync_for_cpu", (uint32_t)(reg->base + prev_off), (uint32_t)prev_len,
                                  "hint=previous_dma_write_not_synced_for_cpu");
        } else {
            uint64_t s_off = udmabuf_read_u64_file(p_off, 0);
            uint64_t s_sz  = udmabuf_read_u64_file(p_sz, reg->size);
            uint64_t s_dir = udmabuf_read_u64_file(p_dir, 0);
            char extra[160];
            if (s_dir != 0 && s_dir != 2) {
                snprintf(extra, sizeof(extra), "sync_direction=%%llu expected=0_or_2", (unsigned long long)s_dir);
                udmabuf_log_violation(reg->name, "CPU_SYNC", "wrong_direction", (uint32_t)(reg->base + prev_off), (uint32_t)prev_len, extra);
            } else if (s_sz == 0 || s_off > reg->size || s_sz > (uint64_t)reg->size - s_off) {
                snprintf(extra, sizeof(extra), "sync_offset=%%llu sync_size=%%llu buf_size=%%u", (unsigned long long)s_off, (unsigned long long)s_sz, reg->size);
                udmabuf_log_violation(reg->name, "CPU_SYNC", "sync_range_overflow", (uint32_t)(reg->base + prev_off), (uint32_t)prev_len, extra);
            } else if (prev_off < s_off || (prev_off + prev_len) > (s_off + s_sz)) {
                snprintf(extra, sizeof(extra), "req=[%%llu..%%llu) synced=[%%llu..%%llu)",
                         prev_off, prev_off + prev_len, (unsigned long long)s_off, (unsigned long long)(s_off + s_sz));
                udmabuf_log_violation(reg->name, "CPU_SYNC", "range_not_covered", (uint32_t)(reg->base + prev_off), (uint32_t)prev_len, extra);
            }
        }
    }
    char st_buf[96];
    snprintf(st_buf, sizeof(st_buf), "1 %%u %%u\\n", (unsigned)(da - reg->base), (unsigned)len);
    udmabuf_write_str_file(p_state, st_buf);
    udmabuf_write_str_file(p_cpu, "0\\n");
}

struct SimpleDmaCtrl {
    int route_idx;
    uint32_t cr_off;
    uint32_t sr_off;
    uint32_t sa_off;
    uint32_t da_off;
    uint32_t btt_off;
};
#define FBB_NUM_DMA_CTRLS %d
static SimpleDmaCtrl dma_ctrls[] = {
%s
};

struct SimpleAxisDmaCtrl {
    int route_idx;
    uint32_t mm2s_cr_off;
    uint32_t mm2s_sr_off;
    uint32_t mm2s_sa_off;
    uint32_t mm2s_len_off;
    uint32_t s2mm_cr_off;
    uint32_t s2mm_sr_off;
    uint32_t s2mm_da_off;
    uint32_t s2mm_len_off;
};
#define FBB_NUM_AXIS_DMA_CTRLS %d
static SimpleAxisDmaCtrl axis_dma_ctrls[] = {
%s
};

static void notify_uio_irq(int route_idx) {
    if (route_idx < 0) return;
    int irq_sock = socket(AF_UNIX, SOCK_STREAM, 0);
    if (irq_sock < 0) return;
    struct sockaddr_un irq_addr;
    memset(&irq_addr, 0, sizeof(irq_addr));
    irq_addr.sun_family = AF_UNIX;
    snprintf(irq_addr.sun_path, sizeof(irq_addr.sun_path), "/tmp/fbb_uio_irq_%%d", route_idx);
    if (connect(irq_sock, (struct sockaddr*)&irq_addr, sizeof(irq_addr)) == 0) {
        uint64_t val = 1;
        send(irq_sock, &val, sizeof(val), 0);
    }
    close(irq_sock);
}

static bool is_valid_dma_range(uint32_t addr, uint32_t len) {
    if (len == 0 || addr < SHM_BASE_ADDR) return false;
    uint64_t end = (uint64_t)addr + (uint64_t)len;
    if (end > (uint64_t)SHM_BASE_ADDR + (uint64_t)SHM_SIZE) return false;
    int num_ranges = (int)(sizeof(shm_mem_ranges) / sizeof(shm_mem_ranges[0]));
    for (int i = 0; i < num_ranges; i++) {
        if (shm_mem_ranges[i].size == 0) continue;
        uint64_t r_start = shm_mem_ranges[i].base;
        uint64_t r_end = r_start + shm_mem_ranges[i].size;
        if ((uint64_t)addr >= r_start && end <= r_end) {
            return true;
        }
    }
    return false;
}

static void process_simple_cdma(volatile uint32_t* shm, uint32_t* old_shm) {
#if FBB_NUM_DMA_CTRLS > 0
    static bool dma_init[FBB_NUM_DMA_CTRLS] = {false};
    static uint32_t last_btt[FBB_NUM_DMA_CTRLS] = {0};
    static uint32_t last_sr[FBB_NUM_DMA_CTRLS] = {0};
    const uint32_t max_words = SHM_SIZE / 4;

    for (int d = 0; d < FBB_NUM_DMA_CTRLS; d++) {
        const SimpleDmaCtrl& c = dma_ctrls[d];
        if (c.cr_off >= max_words || c.sr_off >= max_words || c.sa_off >= max_words ||
            c.da_off >= max_words || c.btt_off >= max_words) {
            continue;
        }
        if (!dma_init[d]) {
            if (shm[c.sr_off] == 0) {
                shm[c.sr_off] = 0x02u; // CDMASR_IDLE
            }
            last_sr[d] = shm[c.sr_off];
            dma_init[d] = true;
        }

        // AXI CDMA W1C handling for IOC_Irq (bit 12), Dly_Irq (bit 13), Err_Irq (bit 14)
        uint32_t cur_sr = shm[c.sr_off];
        if (cur_sr != last_sr[d]) {
            uint32_t w1c_mask = cur_sr & 0x7000u;
            if ((last_sr[d] & w1c_mask) != 0 && (cur_sr & ~0x7000u) == 0) {
                cur_sr = (last_sr[d] & ~w1c_mask) | 0x02u;
                shm[c.sr_off] = cur_sr;
            }
        }
        last_sr[d] = cur_sr;

        // Soft reset (CDMACR bit 2)
        if (shm[c.cr_off] & 0x04u) {
            shm[c.cr_off] &= ~0x04u;
            shm[c.sr_off] = 0x02u;
            shm[c.btt_off] = 0;
            last_btt[d] = 0;
            last_sr[d] = 0x02u;
            continue;
        }

        uint32_t btt = shm[c.btt_off];
        if (btt == 0) {
            last_btt[d] = 0;
            continue;
        }
        if (btt != last_btt[d]) {
            last_btt[d] = btt;
            uint32_t sa = shm[c.sa_off];
            uint32_t da = shm[c.da_off];
            uint32_t cr = shm[c.cr_off];
            uint32_t sr = shm[c.sr_off];

            bool unaligned = ((sa & 3u) != 0 || (da & 3u) != 0);
            bool bad_range = (!is_valid_dma_range(sa, btt) || !is_valid_dma_range(da, btt));
            if (unaligned || bad_range) {
                uint32_t err_bit = unaligned ? (1u << 4) : (1u << 6); // DMAIntErr (bit 4) vs DMADecErr (bit 6)
                uint32_t err_sr = (sr & 0xFFFF0000u) | 0x02u | err_bit;
                if (cr & (1u << 14)) {
                    err_sr |= (1u << 14); // CDMASR_ERR_IRQ
                    notify_uio_irq(c.route_idx);
                }
                shm[c.sr_off] = err_sr;
                last_sr[d] = err_sr;
            } else {
                udmabuf_on_dma_read(sa, btt);
                udmabuf_on_dma_write(da, btt);
                uint8_t* dst_ptr = (uint8_t*)shm + (da - SHM_BASE_ADDR);
                const uint8_t* src_ptr = (const uint8_t*)shm + (sa - SHM_BASE_ADDR);
                memmove(dst_ptr, src_ptr, btt);

                uint32_t next_sr = (sr & ~(0x70u)) | 0x02u; // IDLE, clear error bits (4..6)
                if (cr & (1u << 12)) {
                    next_sr |= (1u << 12); // CDMASR_IOC_IRQ
                    notify_uio_irq(c.route_idx);
                }
                shm[c.sr_off] = next_sr;
                last_sr[d] = next_sr;
            }
        }
    }
#else
    (void)shm;
#endif
    (void)old_shm;
}

template <typename T>
static void process_simple_axi_dma_stream(T* top, volatile uint32_t* shm, VerilatedVcdC* m_trace, uint64_t& vtime) {
#if FBB_NUM_AXIS_DMA_CTRLS > 0
    if constexpr (has_s_axis_tdata<T>::value && has_s_axis_tvalid<T>::value &&
                  has_s_axis_tready<T>::value && has_s_axis_tlast<T>::value &&
                  has_m_axis_tdata<T>::value && has_m_axis_tvalid<T>::value &&
                  has_m_axis_tready<T>::value && has_m_axis_tlast<T>::value) {
        static bool init_done[FBB_NUM_AXIS_DMA_CTRLS] = {false};
        static uint32_t last_mm2s_len[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t last_s2mm_len[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t last_mm2s_sr[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t last_s2mm_sr[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static bool mm2s_active[FBB_NUM_AXIS_DMA_CTRLS] = {false};
        static bool s2mm_active[FBB_NUM_AXIS_DMA_CTRLS] = {false};
        static uint32_t mm2s_sa_latched[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t mm2s_words[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t mm2s_idx[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t s2mm_da_latched[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t s2mm_words[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        static uint32_t s2mm_idx[FBB_NUM_AXIS_DMA_CTRLS] = {0};
        const uint32_t max_words = SHM_SIZE / 4;

        for (int d = 0; d < FBB_NUM_AXIS_DMA_CTRLS; d++) {
            const SimpleAxisDmaCtrl& c = axis_dma_ctrls[d];
            if (c.mm2s_cr_off >= max_words || c.mm2s_sr_off >= max_words ||
                c.mm2s_sa_off >= max_words || c.mm2s_len_off >= max_words ||
                c.s2mm_cr_off >= max_words || c.s2mm_sr_off >= max_words ||
                c.s2mm_da_off >= max_words || c.s2mm_len_off >= max_words) {
                continue;
            }
            if (!init_done[d]) {
                if (shm[c.mm2s_sr_off] == 0) shm[c.mm2s_sr_off] = 0x02u; // Idle
                if (shm[c.s2mm_sr_off] == 0) shm[c.s2mm_sr_off] = 0x02u; // Idle
                last_mm2s_sr[d] = shm[c.mm2s_sr_off];
                last_s2mm_sr[d] = shm[c.s2mm_sr_off];
                top->s_axis_tvalid = 0;
                top->s_axis_tlast = 0;
                top->s_axis_tdata = 0;
                top->m_axis_tready = 0;
                init_done[d] = true;
            }

            // W1C handling for IOC_Irq (12), Dly_Irq (13), Err_Irq (14)
            auto handle_w1c = [&](uint32_t sr_off, uint32_t& last_sr) {
                uint32_t cur_sr = shm[sr_off];
                if (cur_sr != last_sr) {
                    uint32_t w1c_mask = cur_sr & 0x7000u;
                    if ((last_sr & w1c_mask) != 0 && (cur_sr & ~0x7000u) == 0) {
                        cur_sr = (last_sr & ~w1c_mask) | 0x02u;
                        shm[sr_off] = cur_sr;
                    }
                }
                last_sr = cur_sr;
            };
            handle_w1c(c.mm2s_sr_off, last_mm2s_sr[d]);
            handle_w1c(c.s2mm_sr_off, last_s2mm_sr[d]);

            // Soft reset (DMACR bit 2) on either channel resets the AXI DMA controller
            if ((shm[c.mm2s_cr_off] & 0x04u) || (shm[c.s2mm_cr_off] & 0x04u)) {
                shm[c.mm2s_cr_off] &= ~0x04u;
                shm[c.s2mm_cr_off] &= ~0x04u;
                shm[c.mm2s_sr_off] = 0x02u;
                shm[c.s2mm_sr_off] = 0x02u;
                shm[c.mm2s_len_off] = 0;
                shm[c.s2mm_len_off] = 0;
                last_mm2s_sr[d] = 0x02u;
                last_s2mm_sr[d] = 0x02u;
                last_mm2s_len[d] = 0;
                last_s2mm_len[d] = 0;
                mm2s_active[d] = false;
                s2mm_active[d] = false;
                mm2s_idx[d] = 0;
                s2mm_idx[d] = 0;
                top->s_axis_tvalid = 0;
                top->s_axis_tlast = 0;
                top->m_axis_tready = 0;
                continue;
            }

            // Arm S2MM channel when S2MM_LENGTH changes to non-zero (RS bit 0 must be set)
            uint32_t s2mm_len = shm[c.s2mm_len_off];
            if (s2mm_len == 0) {
                last_s2mm_len[d] = 0;
            } else if (s2mm_len != last_s2mm_len[d] && (shm[c.s2mm_cr_off] & 0x01u)) {
                last_s2mm_len[d] = s2mm_len;
                uint32_t da = shm[c.s2mm_da_off];
                uint32_t cr = shm[c.s2mm_cr_off];
                bool unaligned = ((da & 3u) != 0) || ((s2mm_len & 3u) != 0);
                bool bad_range = !is_valid_dma_range(da, s2mm_len);
                if (unaligned || bad_range) {
                    uint32_t err_bit = unaligned ? (1u << 4) : (1u << 6);
                    uint32_t err_sr = 0x02u | err_bit;
                    if (cr & (1u << 14)) {
                        err_sr |= (1u << 14);
                        notify_uio_irq(c.route_idx);
                    }
                    shm[c.s2mm_sr_off] = err_sr;
                    last_s2mm_sr[d] = err_sr;
                } else {
                    udmabuf_on_dma_write(da, s2mm_len);
                    s2mm_da_latched[d] = da;
                    s2mm_words[d] = s2mm_len / 4u;
                    s2mm_idx[d] = 0;
                    s2mm_active[d] = true;
                    shm[c.s2mm_sr_off] = 0x00u; // Running
                    last_s2mm_sr[d] = 0x00u;
                }
            }

            // Arm MM2S channel when MM2S_LENGTH changes to non-zero (RS bit 0 must be set)
            uint32_t mm2s_len = shm[c.mm2s_len_off];
            if (mm2s_len == 0) {
                last_mm2s_len[d] = 0;
            } else if (mm2s_len != last_mm2s_len[d] && (shm[c.mm2s_cr_off] & 0x01u)) {
                last_mm2s_len[d] = mm2s_len;
                uint32_t sa = shm[c.mm2s_sa_off];
                uint32_t cr = shm[c.mm2s_cr_off];
                bool unaligned = ((sa & 3u) != 0) || ((mm2s_len & 3u) != 0);
                bool bad_range = !is_valid_dma_range(sa, mm2s_len);
                if (unaligned || bad_range) {
                    uint32_t err_bit = unaligned ? (1u << 4) : (1u << 6);
                    uint32_t err_sr = 0x02u | err_bit;
                    if (cr & (1u << 14)) {
                        err_sr |= (1u << 14);
                        notify_uio_irq(c.route_idx);
                    }
                    shm[c.mm2s_sr_off] = err_sr;
                    last_mm2s_sr[d] = err_sr;
                } else {
                    udmabuf_on_dma_read(sa, mm2s_len);
                    mm2s_sa_latched[d] = sa;
                    mm2s_words[d] = mm2s_len / 4u;
                    mm2s_idx[d] = 0;
                    mm2s_active[d] = true;
                    shm[c.mm2s_sr_off] = 0x00u; // Running
                    last_mm2s_sr[d] = 0x00u;
                }
            }

            // Drive Verilator AXI4-Stream handshake clock-by-clock until active channels complete
            if (mm2s_active[d] || s2mm_active[d]) {
                // If only S2MM is armed and pipeline is empty, don't burn thousands of idle cycles waiting for MM2S
                if (!mm2s_active[d] && s2mm_active[d] && !top->m_axis_tvalid) {
                    top->m_axis_tready = 1;
                    top->eval();
                    continue;
                }
                uint32_t max_beats = (mm2s_words[d] > s2mm_words[d]) ? mm2s_words[d] : s2mm_words[d];
                uint32_t max_cycles = max_beats * 16u + 64u;
                for (uint32_t cyc = 0; cyc < max_cycles && (mm2s_active[d] || s2mm_active[d]); cyc++) {
                    if (mm2s_active[d] && mm2s_idx[d] < mm2s_words[d]) {
                        const uint32_t* src_ptr = (const uint32_t*)((const uint8_t*)shm + (mm2s_sa_latched[d] - SHM_BASE_ADDR));
                        top->s_axis_tdata = src_ptr[mm2s_idx[d]];
                        top->s_axis_tvalid = 1;
                        top->s_axis_tlast = ((mm2s_idx[d] + 1u) == mm2s_words[d]) ? 1 : 0;
                    } else {
                        top->s_axis_tdata = 0;
                        top->s_axis_tvalid = 0;
                        top->s_axis_tlast = 0;
                    }
                    top->m_axis_tready = s2mm_active[d] ? 1 : 0;
                    top->eval();

                    // Sample handshake before rising clock edge (AXI4-Stream spec)
                    bool s_fire = mm2s_active[d] && top->s_axis_tvalid && top->s_axis_tready;
                    bool m_fire = s2mm_active[d] && top->m_axis_tvalid && top->m_axis_tready;
                    uint32_t m_data = top->m_axis_tdata;
                    bool m_last = top->m_axis_tlast != 0;

                    if constexpr (has_clk<T>::value) {
                        top->clk = 1; top->eval();
                        if (m_trace && vtime < 20000) m_trace->dump(vtime++);
                        top->clk = 0; top->eval();
                        if (m_trace && vtime < 20000) m_trace->dump(vtime++);
                    }

                    if (s_fire) {
                        mm2s_idx[d]++;
                        if (mm2s_idx[d] >= mm2s_words[d]) {
                            mm2s_active[d] = false;
                            uint32_t next_sr = 0x02u; // Idle
                            if (shm[c.mm2s_cr_off] & (1u << 12)) {
                                next_sr |= (1u << 12);
                                notify_uio_irq(c.route_idx);
                            }
                            shm[c.mm2s_sr_off] = next_sr;
                            last_mm2s_sr[d] = next_sr;
                        }
                    }
                    if (m_fire) {
                        uint32_t* dst_ptr = (uint32_t*)((uint8_t*)shm + (s2mm_da_latched[d] - SHM_BASE_ADDR));
                        if (s2mm_idx[d] < s2mm_words[d]) {
                            dst_ptr[s2mm_idx[d]++] = m_data;
                        }
                        if (s2mm_idx[d] >= s2mm_words[d] || m_last) {
                            s2mm_active[d] = false;
                            uint32_t next_sr = 0x02u; // Idle
                            if (shm[c.s2mm_cr_off] & (1u << 12)) {
                                next_sr |= (1u << 12);
                                notify_uio_irq(c.route_idx);
                            }
                            shm[c.s2mm_sr_off] = next_sr;
                            last_s2mm_sr[d] = next_sr;
                        }
                    }
                }
                top->s_axis_tvalid = 0;
                top->s_axis_tlast = 0;
                top->m_axis_tready = 0;
            }
        }
    }
#else
    (void)top; (void)shm; (void)m_trace; (void)vtime;
#endif
}

template <typename T>
void run_sim_loop(T* top, volatile uint32_t* shm, uint32_t* old_shm, VerilatedVcdC* m_trace, uint64_t& vtime) {
    PlSpiBridge bridge(PL_SPI_SOCKET);
    FbbPlantBridge plant_bridge;
    AxiStallEngine axi_engine;
    axi_engine.init();

    // Initial Reset Sequence
    if constexpr (has_rst_n<T>::value) top->rst_n = 1;
    if constexpr (has_clk<T>::value) top->clk = 0;
    if constexpr (has_m_axi_arready<T>::value) top->m_axi_arready = 1;
    if constexpr (has_m_axi_rvalid<T>::value) top->m_axi_rvalid = 0;
    top->eval(); m_trace->dump(vtime++);
    
    if constexpr (has_rst_n<T>::value) top->rst_n = 0;
    top->eval(); 
    if constexpr (has_clk<T>::value) { top->clk = 1; top->eval(); top->clk = 0; top->eval(); }
    m_trace->dump(vtime++);
    
    if constexpr (has_rst_n<T>::value) top->rst_n = 1;
    top->eval(); m_trace->dump(vtime++);

    // Preserve non-zero RTL reset values (e.g. default limits / capability IDs) before first SHM write sync
    for (int i = 0; i < NUM_REGISTERS; i++) {
        if (registers[i].is_wo) {
            uint32_t off = (registers[i].addr - SHM_BASE_ADDR) / 4;
            if (off < SHM_SIZE / 4) {
                shm[off] = 0;
                old_shm[off] = 0;
            }
            continue;
        }
        if constexpr (has_addr<T>::value && has_r_data<T>::value) {
            top->addr = registers[i].addr;
            top->eval();
            uint32_t off = (registers[i].addr - SHM_BASE_ADDR) / 4;
            if (off < SHM_SIZE / 4 && top->r_data != 0xdeadbeef && top->r_data != 0 && shm[off] == 0) {
                shm[off] = top->r_data;
                old_shm[off] = top->r_data;
            }
        }
    }

    const char* gate_env = getenv("FBB_PLANT_START_GATE");
    const char* sync_mode_env = getenv("FBB_PLANT_SYNC_MODE");
    const char* sync_reg_env = getenv("FBB_PLANT_SYNC_REG");
    const char* chaos_env = getenv("FBB_CHAOS_MODE");
    const char* timeout_env = getenv("FBB_PLANT_LOCKSTEP_TIMEOUT_MS");

    bool chaos_active = (chaos_env && (strcmp(chaos_env, "1") == 0 || strcasecmp(chaos_env, "true") == 0 || strcasecmp(chaos_env, "on") == 0));
    bool commit_mode_req = (sync_mode_env && (strcasecmp(sync_mode_env, "commit") == 0 || strcasecmp(sync_mode_env, "lockstep") == 0));

    int sync_reg_idx = -1;
    uint32_t sync_reg_off = 0;
    const char* sync_spec = (sync_reg_env && sync_reg_env[0] != '\\0') ? sync_reg_env : FBB_DEFAULT_PLANT_SYNC_REG;
    if (sync_spec && sync_spec[0] != '\\0') {
        char* endp = nullptr;
        unsigned long parsed_addr = strtoul(sync_spec, &endp, 0);
        bool is_num = (endp != sync_spec && *endp == '\\0');
        for (int i = 0; i < NUM_REGISTERS; i++) {
            uint32_t phys = registers[i].addr;
            uint32_t rel = (phys >= SHM_BASE_ADDR) ? (phys - SHM_BASE_ADDR) : phys;
            if (strcasecmp(registers[i].name, sync_spec) == 0 ||
                (is_num && (phys == parsed_addr || rel == parsed_addr))) {
                uint32_t off = (phys - SHM_BASE_ADDR) / 4;
                if (off < SHM_SIZE / 4) {
                    sync_reg_idx = i;
                    sync_reg_off = off;
                }
                break;
            }
        }
    }

    bool commit_sync = false;
    if constexpr (FbbPlantBridge::is_plant_enabled<T>()) {
        if (commit_mode_req) {
            if (sync_reg_idx >= 0) {
                commit_sync = true;
                printf("[F-BB SYNC] Commit lockstep enabled: reg=%%s (addr=0x%%08x, wo=%%d)\\n",
                       registers[sync_reg_idx].name, registers[sync_reg_idx].addr, registers[sync_reg_idx].is_wo);
                fflush(stdout);
            } else {
                fprintf(stderr, "[F-BB SYNC] Warning: commit mode requested but sync register '%%s' not found; falling back to realtime.\\n",
                        sync_spec ? sync_spec : "");
            }
        }
    }

    bool start_gate_enabled = false;
    if constexpr (FbbPlantBridge::is_plant_enabled<T>()) {
        if (!gate_env || gate_env[0] == '\\0' || strcasecmp(gate_env, "auto") == 0) {
            start_gate_enabled = (chaos_active || commit_sync);
        } else if (strcmp(gate_env, "1") == 0 || strcasecmp(gate_env, "write") == 0 || strcasecmp(gate_env, "true") == 0 || strcasecmp(gate_env, "on") == 0) {
            start_gate_enabled = true;
        }
    }

    long lockstep_timeout_ms = 0;
    if (timeout_env && timeout_env[0] != '\\0') {
        long val = atol(timeout_env);
        if (val > 0) lockstep_timeout_ms = val;
    }

    if (start_gate_enabled || commit_sync) {
        for (int i = 0; i < NUM_REGISTERS; i++) {
            uint32_t off = (registers[i].addr - SHM_BASE_ADDR) / 4;
            if (off >= SHM_SIZE / 4) continue;
            if (registers[i].is_wo) {
                shm[off] = 0;
                old_shm[off] = 0;
            } else {
                old_shm[off] = shm[off];
            }
        }
        printf("[F-BB SYNC] Plant Start-Gate=%%s, SyncMode=%%s\\n",
               start_gate_enabled ? "ON" : "OFF",
               commit_sync ? "commit" : "realtime");
        fflush(stdout);
    }

    bool fw_armed = !start_gate_enabled;
    struct timespec last_commit_ts;
    clock_gettime(CLOCK_MONOTONIC, &last_commit_ts);

    auto sync_reg_to_rtl = [&](int idx) -> bool {
        uint32_t off = (registers[idx].addr - SHM_BASE_ADDR) / 4;
        if (off >= SHM_SIZE / 4) return false;
        if (registers[idx].is_wo) {
            if (shm[off] != 0) {
                if constexpr (has_addr<T>::value) top->addr = registers[idx].addr;
                if constexpr (has_w_data<T>::value) top->w_data = shm[off];
                if constexpr (has_w_en<T>::value) top->w_en = 1;
                top->eval();
                if constexpr (has_clk<T>::value) { top->clk = 1; top->eval(); top->clk = 0; top->eval(); }
                if constexpr (has_w_en<T>::value) top->w_en = 0;
                shm[off] = 0;
                old_shm[off] = 0;
                return true;
            }
        } else if (shm[off] != old_shm[off]) {
            if constexpr (has_addr<T>::value) top->addr = registers[idx].addr;
            if constexpr (has_w_data<T>::value) top->w_data = shm[off];
            if constexpr (has_w_en<T>::value) top->w_en = 1;
            top->eval();
            if constexpr (has_clk<T>::value) { top->clk = 1; top->eval(); top->clk = 0; top->eval(); }
            if constexpr (has_w_en<T>::value) top->w_en = 0;
            old_shm[off] = shm[off];

            // Virtual IPI Register (TRIG) detection, signal relay and auto-clear
            if (strcmp(registers[idx].name, "TRIG") == 0 && shm[off] == 0) {
                FILE* pf = fopen("/tmp/fbb/sys/class/remoteproc/remoteproc0/proxy_pid", "r");
                if (pf) {
                    int pid = 0;
                    if (fscanf(pf, "%%d", &pid) == 1 && pid > 0) {
                        kill(pid, SIGUSR2);
                    }
                    fclose(pf);
                }
                shm[off] = 0xFFFFFFFF;
                old_shm[off] = 0xFFFFFFFF;
                if constexpr (has_addr<T>::value) top->addr = registers[idx].addr;
                if constexpr (has_w_data<T>::value) top->w_data = 0xFFFFFFFF;
                if constexpr (has_w_en<T>::value) top->w_en = 1;
                top->eval();
                if constexpr (has_clk<T>::value) { top->clk = 1; top->eval(); top->clk = 0; top->eval(); }
                if constexpr (has_w_en<T>::value) top->w_en = 0;
            }
            return true;
        }
        return false;
    };

    auto flush_rtl_to_shm = [&]() {
        for (int i = 0; i < NUM_REGISTERS; i++) {
            if (registers[i].is_wo) continue;
            if constexpr (has_addr<T>::value) top->addr = registers[i].addr;
            top->eval();
            uint32_t off = (registers[i].addr - SHM_BASE_ADDR) / 4;
            if (off < SHM_SIZE / 4) {
                if constexpr (has_r_data<T>::value) {
                    if (top->r_data != 0xdeadbeef && top->r_data != old_shm[off]) {
                        shm[off] = top->r_data; old_shm[off] = top->r_data;
                    }
                }
            }
        }
    };

    printf("[Sim] Simulator Started (SHM: %%s)\\n", SHM_FILE); fflush(stdout);
        int loop_count = 0;
        uint64_t sim_cycle = 0;
        while (!Verilated::gotFinish()) {
            sim_cycle++;
            axi_engine.pre_clock(top, sim_cycle);
            if (loop_count++ %% 10000 == 0) {
                printf("[Sim Debug] ");
                int max_debug = (SHM_SIZE / 4 < 16) ? (SHM_SIZE / 4) : 16;
                for (int j = 0; j < max_debug; j++) {
                    printf("shm[%%d]=0x%%x ", j, shm[j]);
                }
                printf("\\n"); fflush(stdout);
            }
            // Process Simple-Mode CDMA / AXI DMA Stream before syncing SHM registers with RTL
            process_simple_cdma(shm, old_shm);
            process_simple_axi_dma_stream(top, shm, m_trace, vtime);

            bool sync_triggered = false;
            if (commit_sync) {
                sync_triggered = registers[sync_reg_idx].is_wo
                    ? (shm[sync_reg_off] != 0)
                    : (shm[sync_reg_off] != old_shm[sync_reg_off]);
                if (sync_triggered) {
                    __atomic_thread_fence(__ATOMIC_ACQUIRE);
                    fw_armed = true;
                } else if (lockstep_timeout_ms > 0 && fw_armed) {
                    struct timespec now;
                    clock_gettime(CLOCK_MONOTONIC, &now);
                    long long waited_ms = (long long)(now.tv_sec - last_commit_ts.tv_sec) * 1000LL +
                                          (long long)(now.tv_nsec - last_commit_ts.tv_nsec) / 1000000LL;
                    if (waited_ms >= lockstep_timeout_ms) {
                        sync_triggered = true;
                    }
                }
            }

            // Synchronize Write from SHM to RTL (atomic batch on commit strobe when commit_sync is active)
            if (!commit_sync || sync_triggered) {
                for (int i = 0; i < NUM_REGISTERS; i++) {
                    if (commit_sync && i == sync_reg_idx) continue;
                    if (sync_reg_to_rtl(i) && !commit_sync) {
                        fw_armed = true;
                    }
                }
                if (commit_sync && sync_triggered) {
                    sync_reg_to_rtl(sync_reg_idx);
                }
            }

            // UI Injection Handling for Input Pins (Verilator 32bit array support)
            // If TRI bit is 1, apply SHM value to l_pins_i
            if constexpr (has_l_pins_i<T>::value) {
                for (int w = 0; w < 4; w++) {
                    top->l_pins_i[w] = shm[SHM_SIZE/4 - 4 + w];
                }
            }

            bool plant_driven = false;
            bool step_executed = false;
            if constexpr (FbbPlantBridge::is_plant_enabled<T>()) {
                bool allow_step = fw_armed && (!commit_sync || sync_triggered);
                if (allow_step) {
                    top->eval();
                    plant_driven = plant_bridge.step(top, shm, SHM_SIZE, sim_cycle, axi_engine, m_trace, vtime);
                    step_executed = plant_driven;
                    clock_gettime(CLOCK_MONOTONIC, &last_commit_ts);
                } else {
                    top->eval();
                    plant_driven = true;
                }
                flush_rtl_to_shm();
            } else {
                // Synchronize Read from RTL to SHM (non-plant scenarios)
                flush_rtl_to_shm();
                top->eval();
                if constexpr (has_clk<T>::value) {
                    top->clk = 1;
                    top->eval();
                    axi_engine.post_clock(top, shm, SHM_SIZE, sim_cycle);
                    top->clk = 0;
                    top->eval();
                }
            }
            if constexpr (has_irq_out<T>::value) {
                static int last_irq = 0;
                if (top->irq_out && !last_irq) {
                    notify_uio_irq(0);
                    last_irq = 1;
                } else if (!top->irq_out) {
                    last_irq = 0;
                }
            }
            if constexpr (has_mcore_irq_out<T>::value) {
                static int last_mcore_irq = 0;
                if (top->mcore_irq_out && !last_mcore_irq) {
                    FILE* pf = fopen("/tmp/fbb/sys/class/remoteproc/remoteproc0/pid", "r");
                    if (pf) {
                        int pid = 0;
                        if (fscanf(pf, "%%d", &pid) == 1 && pid > 0) {
                            kill(pid, SIGUSR1);
                            last_mcore_irq = 1;
                        }
                        fclose(pf);
                    }
                } else if (!top->mcore_irq_out) {
                    last_mcore_irq = 0;
                }
            }
            if (!plant_driven) {
                m_trace->dump(vtime++);
                bridge.tick(top);
                usleep(100);
            } else {
                bridge.tick(top);
                if (step_executed) {
                    plant_bridge.pace();
                } else {
                    usleep(50);
                }
            }
        }
}

int main(int argc, char** argv) {
    signal(SIGPIPE, SIG_IGN);
    Verilated::commandArgs(argc, argv);
    Vvfpga_top* top = new Vvfpga_top;
    int fd = open(SHM_FILE, O_CREAT | O_RDWR, 0666);
    if (ftruncate(fd, SHM_SIZE) == -1) {
        perror("ftruncate");
        return 1;
    }
    volatile uint32_t* shm = (volatile uint32_t*)mmap(NULL, SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    uint32_t* old_shm = new uint32_t[SHM_SIZE/4]; memset(old_shm, 0xFF, SHM_SIZE);

    Verilated::traceEverOn(true);
    VerilatedVcdC* m_trace = new VerilatedVcdC;
    volatile_trace = m_trace;
    signal(SIGTERM, handle_sigterm);
    signal(SIGINT, handle_sigterm);
    top->trace(m_trace, 99);
    m_trace->open("vfpga.vcd");
    uint64_t vtime = 0;
    
    run_sim_loop(top, shm, old_shm, m_trace, vtime);

    m_trace->close();
    delete[] old_shm;
    return 0;
}
""" % (
            min_base,
            plant_sync_reg_default.replace("\\", "\\\\").replace('"', '\\"'),
            ", ".join(reg_defs),
            len(reg_defs),
            ",\n".join(mem_ranges),
            num_udmabuf_regions,
            ",\n".join(udmabuf_defs),
            num_dma_ctrls,
            ",\n".join(dma_ctrl_defs),
            num_axis_dma_ctrls,
            ",\n".join(axis_dma_ctrl_defs),
        )


MAX_SOC_GPIO_PINS = 118


def _parse_dts_ints(raw_val):
    """Parse scalar or space/comma-separated integer DTS property values."""
    if raw_val is None or isinstance(raw_val, bool):
        return []
    if isinstance(raw_val, (int, float)):
        return [int(raw_val)]
    tokens = raw_val if isinstance(raw_val, (list, tuple)) else str(raw_val).replace(",", " ").split()
    out = []
    for tok in tokens:
        try:
            out.append(int(str(tok).strip(), 0))
        except (ValueError, TypeError):
            continue
    return out


def _apply_gpio_pin_metadata(dev, dev_info):
    """Populate pin_count / channel_pins from standard Linux/Xilinx GPIO DTS properties."""
    extra = getattr(dev, "extra_props", None)
    if not isinstance(extra, dict):
        return

    def clamp_channel_list(raw_widths):
        widths = []
        remaining = MAX_SOC_GPIO_PINS
        for w in raw_widths:
            if w <= 0 or remaining <= 0:
                continue
            clamped = min(32, w, remaining)
            widths.append(clamped)
            remaining -= clamped
        return widths

    for key in ("fbb,channel-pins", "channel_pins"):
        if key in extra:
            widths = clamp_channel_list(_parse_dts_ints(extra[key]))
            if widths:
                dev_info["channel_pins"] = widths
                dev_info["pin_count"] = sum(widths)
                return

    if "xlnx,gpio-width" in extra:
        raw_widths = _parse_dts_ints(extra.get("xlnx,gpio-width"))[:1]
        if "xlnx,gpio2-width" in extra:
            raw_widths.extend(_parse_dts_ints(extra.get("xlnx,gpio2-width"))[:1])
        widths = clamp_channel_list(raw_widths)
        if widths:
            dev_info["channel_pins"] = widths
            dev_info["pin_count"] = sum(widths)
            return

    for key in ("ngpios", "pin_count", "pins"):
        if key in extra:
            vals = _parse_dts_ints(extra[key])
            if len(vals) == 1 and vals[0] > 0:
                dev_info["pin_count"] = min(vals[0], MAX_SOC_GPIO_PINS)
                return
            if len(vals) > 1:
                widths = clamp_channel_list(vals)
                if widths:
                    dev_info["channel_pins"] = widths
                    dev_info["pin_count"] = sum(widths)
                    return


class ManifestGenerator(BaseGenerator):
    """
    @class ManifestGenerator
    @intent:responsibility
        Web ダッシュボード（React/Express）が使用する board_manifest.json を出力する。
    @intent:rationale
        PPA プラグイン（OLED, 7seg, ADC, Flash, HUB75 等）の UI ウィジェット設定、
        共有メモリパス、UART ポート番号、レジスタリストを単一 JSON に集約し、
        ダッシュボードが外部設定なしで自動的にリアルタイム可視化 UI を構成できるようにする。
    """

    # @intent:rationale Webダッシュボードのバックエンドが、現在ロードされているシナリオのディレクトリ（config.dtsの配置場所）を特定し、そこにレイアウトファイルを保存・復元できるようにするため、メタデータに scenario_dir を追加します。
    def generate(self, model: BoardModel):
        shm_name = model.name
        shm_size = SystemConfigGenerator.compute_shm_size(model)
        project_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../"))
        manifest = {
            "board": shm_name,
            "model": getattr(model, "model_name", "generic-vfpga"),
            "shm_path": f"/tmp/{shm_name}",
            "shm_size": shm_size,
            "project_root": project_root,
            "scenario_dir": getattr(model, "scenario_dir", ""),
            "hdmi_output_path": "/tmp/hdmi_output.bmp",
            "devices": [],
            "uarts": [
                {"name": d.name, "port": int(d.extra_props.get("port", 2000 + idx))}
                for idx, d in enumerate(model.get_uart_devices())
            ],
        }
        # Discover PPA plugin UI widgets (ADR #005)
        sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../../src/controller")))
        try:
            from vlogic_controller import discover_plugins

            discovered_plugins = discover_plugins(getattr(model, "scenario_dir", ""))
        except Exception:
            discovered_plugins = {}

        def find_plugin_for_compat(compat_str):
            import re

            if not compat_str or not discovered_plugins:
                return None
            if compat_str in discovered_plugins:
                return discovered_plugins[compat_str]
            for k, v in discovered_plugins.items():
                if compat_str in k or k in compat_str:
                    return v
            items = re.findall(r"[a-zA-Z0-9_-]+,[a-zA-Z0-9_-]+", compat_str)
            for item in items:
                if item in discovered_plugins:
                    return discovered_plugins[item]
                for k, v in discovered_plugins.items():
                    if item in k or k in item:
                        return v
            for item in re.findall(r"[a-zA-Z0-9_-]+", compat_str):
                if item in discovered_plugins:
                    return discovered_plugins[item]
            return None

        for dev in model.devices:
            dev_info = {
                "name": dev.name,
                "node_name": getattr(dev, "node_name", dev.name.split("_")[0]),
                "label": getattr(dev, "label", None),
                "type": dev.type,
                "path": dev.path,
                "base_addr": dev.base_addr,
                "size": getattr(dev, "size", 0),
                "base_reg": dev.base_reg,
                "registers": [
                    {
                        "name": r.name,
                        "logical_name": r.logical_name or r.name,
                        "offset": r.offset,
                        "direction_mode": getattr(r, "direction_mode", None),
                        "group": getattr(r, "group", "General"),
                    }
                    for r in dev.registers
                ],
                "extra": dev.extra_props,
            }
            _apply_gpio_pin_metadata(dev, dev_info)
            if dev.type == "evdev":
                ev_base = os.path.basename(dev.path or "event0")
                dev_info["fifo_path"] = f"/tmp/fbb_evdev_{ev_base}"
                dev_info["abs_x_max"] = int(dev.extra_props.get("abs_x_max", 255))
                dev_info["abs_y_max"] = int(dev.extra_props.get("abs_y_max", 255))
            if dev.type == "alsa":
                al_base = os.path.basename(dev.path or "pcmC0D0p")
                dev_info["stream_path"] = f"/tmp/fbb_alsa_{al_base}"
                dev_info["sample_rate"] = int(dev.extra_props.get("sample_rate", 48000))
                dev_info["channels"] = int(dev.extra_props.get("channels", 2))
                dev_info["period_frames"] = int(dev.extra_props.get("period_frames", 512))
                dev_info["format"] = "S16_LE"
            compat_str = None
            if hasattr(dev, "extra_props") and isinstance(dev.extra_props, dict):
                compat_str = dev.extra_props.get("compatible")
            if not compat_str and hasattr(dev, "compatible"):
                compat_str = getattr(dev, "compatible", None)
            if not compat_str:
                node_name = getattr(dev, "node_name", "") or ""
                if "matrix" in dev.name or "matrix" in node_name:
                    compat_str = "generic,hub75-matrix"
            if compat_str:
                plugin_info = find_plugin_for_compat(compat_str)
                if plugin_info:
                    dev_info["compatible"] = compat_str
                    if plugin_info.get("ui_widget"):
                        ui_w = dict(plugin_info.get("ui_widget"))
                        ui_w["title"] = ui_w.get("title", dev.name)
                        # Override ui_widget properties from DTS if specified
                        if isinstance(dev.extra_props, dict):
                            if "grid_size" in dev.extra_props:
                                gs = dev.extra_props["grid_size"]
                                if isinstance(gs, str):
                                    try:
                                        gs = [int(x) for x in gs.split()]
                                    except Exception:
                                        pass
                                dev_info["grid_size"] = gs
                            if "shm_name" in dev.extra_props:
                                dev_info["shm_name"] = dev.extra_props["shm_name"]
                                dev_info["shm_path"] = f"/dev/shm/{dev.extra_props['shm_name']}"
                            if "panel_count" in dev.extra_props:
                                dev_info["panel_count"] = dev.extra_props["panel_count"]
                            if "chain_layout" in dev.extra_props:
                                dev_info["chain_layout"] = dev.extra_props["chain_layout"]

                            if "controls" in ui_w and isinstance(ui_w["controls"], list):
                                new_controls = []
                                for ctrl in ui_w["controls"]:
                                    ctrl_copy = dict(ctrl)
                                    if "grid_size" in dev.extra_props:
                                        gs = dev.extra_props["grid_size"]
                                        if isinstance(gs, str):
                                            try:
                                                gs = [int(x) for x in gs.split()]
                                            except Exception:
                                                pass
                                        ctrl_copy["grid_size"] = gs
                                    if "shm_name" in dev.extra_props:
                                        ctrl_copy["shm_file"] = dev.extra_props["shm_name"]
                                    new_controls.append(ctrl_copy)
                                ui_w["controls"] = new_controls
                        dev_info["ui_widget"] = ui_w
                    if plugin_info.get("shm_path") and "shm_path" not in dev_info:
                        dev_info["shm_path"] = plugin_info.get("shm_path")

            if dev.type == "i2c" and hasattr(dev, "i2c_slaves"):
                slaves = []
                for s in dev.i2c_slaves:
                    s_info = {"name": s.name, "addr": s.addr, "compatible": s.compatible}
                    plugin_info = find_plugin_for_compat(s.compatible)
                    if plugin_info and plugin_info.get("ui_widget"):
                        ui_w = dict(plugin_info.get("ui_widget"))
                        base_title = ui_w.get("title", s.name)
                        ui_w["title"] = f"{base_title} (0x{s.addr:02X})"
                        s_info["ui_widget"] = ui_w
                    slaves.append(s_info)
                dev_info["i2c_slaves"] = slaves
            if dev.type == "spi" and hasattr(dev, "spi_slaves"):
                slaves = []
                for s in dev.spi_slaves:
                    s_info = {"name": s.name, "cs": s.cs, "compatible": s.compatible}
                    plugin_info = find_plugin_for_compat(s.compatible)
                    if plugin_info and plugin_info.get("ui_widget"):
                        ui_w = dict(plugin_info.get("ui_widget"))
                        base_title = ui_w.get("title", s.name)
                        ui_w["title"] = f"{base_title} (CS{s.cs})"
                        s_info["ui_widget"] = ui_w
                    slaves.append(s_info)
                dev_info["spi_slaves"] = slaves
            manifest["devices"].append(dev_info)
        return json.dumps(manifest, indent=4)


class RustPACGenerator(BaseGenerator):
    """
    @class RustPACGenerator
    @intent:responsibility
        Rust ファームウェア用の PAC (Peripheral Access Crate) ソースコードを生成する。
    @intent:rationale
        Rust の所有権モデルおよび volatile アクセス API に適合したレジスタ抽象構造体を提供し、
        Peripherals::take() シングルトンパターンによる安全なハードウェアアクセスを実現する。
    """

    def generate(self, model: BoardModel) -> str:
        devs = model.get_uio_devices()
        if not devs:
            return "// No UIO/GPIO devices defined in DTS for PAC generation.\n"

        struct_fields = []
        reg_instantiations = []

        for dev in devs:
            for r in dev.registers:
                phys_addr = dev.base_addr + int(r.offset, 0)
                field_name = r.name.lower()
                struct_fields.append(f"    pub {field_name}: Register<u32>,")
                reg_instantiations.append(f"            {field_name}: Register::new(0x{phys_addr:08x}),")

        struct_fields_str = "\n".join(struct_fields)
        reg_instantiations_str = "\n".join(reg_instantiations)

        return f"""// Auto-generated PAC (Peripheral Access Crate)
#![allow(unused)]

pub struct Register<T> {{
    ptr: *mut T,
}}

impl<T> Register<T> {{
    pub const fn new(address: usize) -> Self {{
        Self {{ ptr: address as *mut T }}
    }}
    
    pub fn read(&self) -> T where T: Copy {{
        unsafe {{ core::ptr::read_volatile(self.ptr) }}
    }}
    
    pub fn write(&self, value: T) where T: Copy {{
        unsafe {{ core::ptr::write_volatile(self.ptr, value) }}
    }}
}}

pub struct Vfpga {{
{struct_fields_str}
}}

impl Vfpga {{
    pub const fn new() -> Self {{
        Self {{
{reg_instantiations_str}
        }}
    }}
}}

pub struct Peripherals {{
    pub vfpga: Vfpga,
}}

static mut TAKEN: bool = false;

impl Peripherals {{
    pub fn take() -> Option<Self> {{
        unsafe {{
            if TAKEN {{
                None
            }} else {{
                TAKEN = true;
                Some(Self {{
                    vfpga: Vfpga::new(),
                }})
            }}
        }}
    }}
}}
"""
