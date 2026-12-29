"""
@file src/controller/vlogic_controller.py
@intent:responsibility
    GTR/DTS からペリフェラルプロセス（I2C/SPI/UART/CAN/HUB75 等）と共有メモリ・PTY ブリッジを統括起動し、
    SIGTERM/SIGINT 受信時に子プロセスを確実に停止するバックエンドオーケストレーター。
"""
import time
import sys
import re
import os
import mmap
import glob
import shutil
import signal
import socket
import threading
import select
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../"))
SHM_NAME = "vfpga_reg"
excluded_uarts = set()

sys.path.append(os.path.join(PROJECT_ROOT, "scripts"))
from vfpga.parser import DTSParser

SUPPORTED_PPA_SCHEMA_VERSION = 1

def validate_plugin_manifest(mfile, data):
    """
    Validates a PPA plugin manifest against the PPA Schema specification.
    Returns (is_valid, errors, schema_version)
    """
    errors = []
    if not isinstance(data, dict):
        return False, ["Root element must be a JSON object"], 0

    schema_ver = data.get("schema_version")
    if schema_ver is None:
        schema_ver = 1
    elif not isinstance(schema_ver, int) or schema_ver < 1:
        errors.append(f"Invalid 'schema_version': {schema_ver}. Must be a positive integer.")
    elif schema_ver > SUPPORTED_PPA_SCHEMA_VERSION:
        errors.append(f"Unsupported 'schema_version': {schema_ver} (Max supported: {SUPPORTED_PPA_SCHEMA_VERSION}). Please upgrade F-BB.")

    name = data.get("name")
    if not name or not isinstance(name, str):
        errors.append("Missing or invalid 'name' in manifest.")

    periphs = data.get("peripherals")
    panes = data.get("panes")
    commands = data.get("commands")
    has_dppa_or_cmd = (isinstance(panes, list) and len(panes) > 0) or (isinstance(commands, list) and len(commands) > 0)

    if periphs is not None:
        if not isinstance(periphs, list):
            errors.append("'peripherals' must be a list of objects.")
        else:
            for idx, p in enumerate(periphs):
                if not isinstance(p, dict):
                    errors.append(f"peripherals[{idx}] must be a JSON object.")
                    continue
                if not p.get("compatible"):
                    errors.append(f"peripherals[{idx}] is missing required field 'compatible'.")
                if not p.get("bus"):
                    errors.append(f"peripherals[{idx}] is missing required field 'bus'.")
    elif not data.get("compatible") and not has_dppa_or_cmd:
        errors.append("Manifest must define 'peripherals', 'compatible', 'panes', or 'commands'.")

    return len(errors) == 0, errors, schema_ver

def discover_plugins(scenario_dir=None):
    """
    Scans 5 plugin search locations for fbb-plugin.json manifests (PPA ADR #005):
    1. <scenario_dir>/plugins/
    2. <project_root>/.fbb/plugins/
    3. ~/.fbb/plugins/
    4. /usr/local/share/fbb/plugins/
    5. $FBB_PLUGIN_PATH
    Returns a dict mapping compatible_string -> plugin_info
    """
    import json
    search_paths = []
    
    # 1. Scenario local
    if scenario_dir:
        search_paths.append(os.path.join(scenario_dir, "plugins"))
    
    # 2. Project local
    search_paths.append(os.path.join(PROJECT_ROOT, ".fbb/plugins"))
    search_paths.append(os.path.join(PROJECT_ROOT, "src/peripherals/official_plugins"))
    
    # 3. User home
    user_home_fbb = os.path.expanduser("~/.fbb/plugins")
    search_paths.append(user_home_fbb)
    
    # 4. System wide
    search_paths.append("/usr/local/share/fbb/plugins")
    
    # 5. Environment variable FBB_PLUGIN_PATH
    env_path = os.getenv("FBB_PLUGIN_PATH")
    if env_path:
        for p in env_path.split(":"):
            if p.strip():
                search_paths.append(p.strip())
                
    discovered = {}
    
    # Iterate in reverse so higher-priority paths overwrite lower-priority ones
    for spath in reversed(search_paths):
        if not os.path.exists(spath):
            continue
        
        manifest_files = []
        # Check direct manifest or subdirectories
        for root, dirs, files in os.walk(spath):
            if "fbb-plugin.json" in files:
                manifest_files.append(os.path.join(root, "fbb-plugin.json"))
                
        for mfile in manifest_files:
            try:
                plugin_dir = os.path.dirname(mfile)
                with open(mfile, "r", encoding="utf-8") as f:
                    data = json.load(f)

                is_valid, errors, schema_ver = validate_plugin_manifest(mfile, data)
                if not is_valid:
                    print(f"[Python] ⚠️ Warning: Rejecting invalid plugin manifest {mfile}: {', '.join(errors)}")
                    continue

                peripherals = data.get("peripherals", [])
                for p in peripherals:
                    compat = p.get("compatible")
                    if compat:
                        ui_widget = p.get("ui_widget")
                        if ui_widget and isinstance(ui_widget, dict) and "board_svg" in ui_widget:
                            svg_path = os.path.join(plugin_dir, ui_widget["board_svg"])
                            if os.path.exists(svg_path):
                                try:
                                    with open(svg_path, "r", encoding="utf-8") as sf:
                                        ui_widget["board_svg_content"] = sf.read()
                                except Exception as se:
                                    print(f"[Python] Warning: Could not read {svg_path}: {se}")
                        discovered[compat] = {
                            "manifest_path": mfile,
                            "plugin_dir": plugin_dir,
                            "schema_version": schema_ver,
                            "binary": p.get("binary"),
                            "default_args": p.get("default_args", []),
                            "ui_widget": ui_widget,
                            "bindings": p.get("bindings", {})
                        }
            except Exception as e:
                print(f"[Python] Warning: Could not parse plugin manifest {mfile}: {e}")
                
    return discovered



def get_peripherals_from_dts(dts_path):
    peripherals = []
    try:
        if not os.path.exists(dts_path):
            return peripherals
        board_model = DTSParser.parse(dts_path)
        uart_count = 0
        for dev in board_model.devices:
            if dev.type == 'i2c':
                bus_id = int(dev.extra_props.get('bus_id', '1'), 0)
                for slave in dev.i2c_slaves:
                    peripherals.append({
                        'type': 'i2c',
                        'bus_id': bus_id,
                        'addr': slave.addr,
                        'compatible': slave.compatible,
                        'mock_file': slave.mock_file,
                        'init_val': slave.init_val
                    })
            elif dev.type == 'spi':
                bus_id = int(dev.extra_props.get('bus_id', '0'), 0)
                for slave in dev.spi_slaves:
                    peripherals.append({
                        'type': 'spi',
                        'bus_id': bus_id,
                        'cs': slave.cs,
                        'compatible': slave.compatible,
                        'mock_file': slave.mock_file,
                        'init_val': slave.init_val
                    })
            elif dev.type == 'uart':
                uart_count += 1
                peripheral_type = dev.extra_props.get('fbb,peripheral-type')
                if peripheral_type:
                    peripherals.append({
                        'type': 'uart',
                        'compatible': dev.extra_props.get('compatible', 'xlnx,xps-uart'),
                        'peripheral_type': peripheral_type,
                        'uart_id': uart_count
                    })
    except Exception as e:
        print(f"[Python] Error parsing peripherals in DTS: {e}")
    return peripherals

def setup_uio_sysfs(dts_path):
    """Populate Linux-compatible /sys/class/uio/uioX metadata under /tmp/fbb/sys/class/uio."""
    uio_root = "/tmp/fbb/sys/class/uio"
    try:
        shutil.rmtree(uio_root, ignore_errors=True)
        os.makedirs(uio_root, exist_ok=True)
        if not os.path.exists(dts_path):
            return
        board_model = DTSParser.parse(dts_path)
        for dev in board_model.get_uio_devices():
            if not dev.path or not dev.path.startswith("/dev/uio"):
                continue
            uio_name = os.path.basename(dev.path)
            dev_dir = os.path.join(uio_root, uio_name)
            map0_dir = os.path.join(dev_dir, "maps", "map0")
            os.makedirs(map0_dir, exist_ok=True)
            files = {
                os.path.join(dev_dir, "name"): f"{dev.name}\n",
                os.path.join(dev_dir, "version"): "1.0\n",
                os.path.join(dev_dir, "event"): "0\n",
                os.path.join(map0_dir, "name"): f"{dev.name}\n",
                os.path.join(map0_dir, "addr"): f"0x{dev.base_addr:08x}\n",
                os.path.join(map0_dir, "size"): f"0x{dev.size:x}\n",
                os.path.join(map0_dir, "offset"): "0x0\n",
            }
            for fpath, content in files.items():
                with open(fpath, "w") as fp:
                    fp.write(content)
    except Exception as e:
        print(f"[Python] Warning: Could not populate /sys/class/uio metadata: {e}")


def setup_udmabuf_sysfs(dts_path):
    """Populate Linux ikwzm/u-dma-buf compatible /sys/class/u-dma-buf/<name> metadata under /tmp/fbb/sys/class/u-dma-buf."""
    udma_root = "/tmp/fbb/sys/class/u-dma-buf"
    state_root = "/tmp/fbb_udmabuf_state"
    try:
        shutil.rmtree(udma_root, ignore_errors=True)
        shutil.rmtree(state_root, ignore_errors=True)
        os.makedirs(udma_root, exist_ok=True)
        os.makedirs(state_root, exist_ok=True)
        if not os.path.exists(dts_path):
            return
        board_model = DTSParser.parse(dts_path)
        for dev in board_model.get_udmabuf_devices():
            dev_name = os.path.basename(dev.path) if dev.path else dev.name
            dev_dir = os.path.join(udma_root, dev_name)
            os.makedirs(dev_dir, exist_ok=True)
            sync_mode = str(dev.extra_props.get("sync-mode", "1")).strip()
            dma_coherent = "1" if "dma-coherent" in dev.extra_props else "0"
            files = {
                os.path.join(dev_dir, "phys_addr"): f"0x{dev.base_addr:08x}\n",
                os.path.join(dev_dir, "size"): f"{dev.size}\n",
                os.path.join(dev_dir, "sync_mode"): f"{sync_mode}\n",
                os.path.join(dev_dir, "sync_offset"): "0\n",
                os.path.join(dev_dir, "sync_size"): f"{dev.size}\n",
                os.path.join(dev_dir, "sync_direction"): "0\n",
                os.path.join(dev_dir, "sync_for_cpu"): "0\n",
                os.path.join(dev_dir, "sync_for_device"): "0\n",
                os.path.join(dev_dir, "dma_coherent"): f"{dma_coherent}\n",
            }
            for fpath, content in files.items():
                with open(fpath, "w") as fp:
                    fp.write(content)
    except Exception as e:
        print(f"[Python] Warning: Could not populate /sys/class/u-dma-buf metadata: {e}")


def setup_evdev_fifos(dts_path):
    """Create Linux evdev-compatible backing FIFOs under /tmp/fbb_evdev_<eventN>."""
    try:
        for old_fifo in glob.glob("/tmp/fbb_evdev_*"):
            try:
                os.remove(old_fifo)
            except OSError:
                pass
        if not os.path.exists(dts_path):
            return
        board_model = DTSParser.parse(dts_path)
        for dev in board_model.get_evdev_devices():
            ev_base = os.path.basename(dev.path or "event0")
            fifo_path = f"/tmp/fbb_evdev_{ev_base}"
            try:
                os.mkfifo(fifo_path, 0o666)
                os.chmod(fifo_path, 0o666)
            except FileExistsError:
                pass
    except Exception as e:
        print(f"[Python] Warning: Could not create evdev FIFOs: {e}")


def setup_alsa_pipes(dts_path):
    """Create minimal ALSA playback backing FIFOs under /tmp/fbb_alsa_<pcmName>."""
    try:
        for old_p in glob.glob("/tmp/fbb_alsa_*"):
            try:
                os.remove(old_p)
            except OSError:
                pass
        if not os.path.exists(dts_path):
            return
        board_model = DTSParser.parse(dts_path)
        for dev in board_model.get_alsa_devices():
            al_base = os.path.basename(dev.path or "pcmC0D0p")
            fifo_path = f"/tmp/fbb_alsa_{al_base}"
            try:
                os.mkfifo(fifo_path, 0o666)
                os.chmod(fifo_path, 0o666)
            except FileExistsError:
                pass
    except Exception as e:
        print(f"[Python] Warning: Could not create ALSA FIFOs: {e}")


def get_shm_info_from_dts(dts_path):
    regions = []
    try:
        if not os.path.exists(dts_path):
            return regions
        board_model = DTSParser.parse(dts_path)
        for dev in board_model.devices:
            is_uio = (dev.type == 'uio')
            is_gpio = (dev.type == 'gpio')
            is_shm = (dev.type in ('uio', 'gpio', 'dma', 'udmabuf'))
            regions.append({
                'name': dev.name,
                'base_addr': dev.base_addr,
                'size': dev.size,
                'is_uio': is_uio,
                'is_gpio': is_gpio,
                'is_shm': is_shm
            })
    except Exception as e:
        print(f"[Python] Error parsing DTS: {e}")
    return regions


def uart_bridge_thread(uart_file, port):
    print(f"[Python] Starting persistent UART bridge for {uart_file} on port {port}...")
    
    server_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        server_sock.bind(('0.0.0.0', port))
        server_sock.listen(5)
        server_sock.setblocking(False)
    except Exception as e:
        print(f"[Python] Error binding UART port {port}: {e}")
        return

    clients = []
    current_pts_path = None
    pts_fd = -1
    history_buffer = bytearray()
    MAX_HISTORY = 65536

    while True:
        # 1. Non-blocking accept for new TCP clients
        try:
            conn, addr = server_sock.accept()
            conn.setblocking(False)
            clients.append(conn)
            print(f"[Python] UART {port} connected from {addr}")
            if history_buffer:
                try:
                    conn.sendall(history_buffer)
                except Exception:
                    pass
        except (BlockingIOError, socket.error):
            pass

        # 2. Check if PTS path in file changed or needs opening
        if os.path.exists(uart_file):
            try:
                with open(uart_file, 'r') as fp:
                    new_pts = fp.read().strip()
                if new_pts and new_pts != current_pts_path:
                    if pts_fd >= 0:
                        try: os.close(pts_fd)
                        except Exception: pass
                        pts_fd = -1
                    current_pts_path = new_pts
                    history_buffer.clear()
                    try:
                        pts_fd = os.open(current_pts_path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
                        print(f"[Python] UART {port} attached to PTY {current_pts_path}")
                    except Exception:
                        pts_fd = -1
            except Exception:
                pass

        # If pts_fd is not open, try to reopen current_pts_path if it exists
        if pts_fd < 0 and current_pts_path and os.path.exists(current_pts_path):
            try:
                pts_fd = os.open(current_pts_path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
                history_buffer.clear()
            except Exception:
                pts_fd = -1

        # 3. Multiplex I/O between PTY and all TCP clients
        read_fds = []
        if pts_fd >= 0:
            read_fds.append(pts_fd)
        read_fds.extend(clients)

        if not read_fds:
            time.sleep(0.05)
            continue

        try:
            r, _, _ = select.select(read_fds, [], [], 0.05)
        except Exception:
            time.sleep(0.02)
            continue

        # Forward PTY data to all TCP clients
        if pts_fd in r:
            try:
                data = os.read(pts_fd, 1024)
                if data:
                    history_buffer.extend(data)
                    if len(history_buffer) > MAX_HISTORY:
                        history_buffer = history_buffer[-MAX_HISTORY:]
                    dead_clients = []
                    for c in clients:
                        try:
                            c.sendall(data)
                        except Exception:
                            dead_clients.append(c)
                    for dc in dead_clients:
                        if dc in clients:
                            clients.remove(dc)
                else:
                    # EOF: process closed master PTY
                    try: os.close(pts_fd)
                    except Exception: pass
                    pts_fd = -1
            except (OSError, IOError):
                try: os.close(pts_fd)
                except Exception: pass
                pts_fd = -1

        # Forward TCP client data to PTY
        for c in list(clients):
            if c in r:
                try:
                    cdata = c.recv(1024)
                    if cdata:
                        if pts_fd >= 0:
                            try: os.write(pts_fd, cdata)
                            except Exception: pass
                    else:
                        clients.remove(c)
                        try: c.close()
                        except Exception: pass
                except Exception:
                    if c in clients:
                        clients.remove(c)
                    try: c.close()
                    except Exception: pass

def update_uart_map(active_bridges):
    import json
    try:
        mapping = {os.path.basename(f): port for f, port in active_bridges.items()}
        map_path = os.path.join(PROJECT_ROOT, "dashboard/data/uart_map.json")
        with open(map_path, "w") as f:
            json.dump(mapping, f)
    except Exception as e:
        print(f"[Python] Error updating UART map: {e}")

def uart_discovery_thread():
    # key: uart_file_path -> (thread, port)
    active_bridges = {}
    base_port_env = os.getenv("FBB_UART_BASE_PORT")
    if base_port_env:
        try:
            base_port = int(base_port_env)
        except ValueError:
            base_port = 2000
    else:
        base_port = 2000
    next_port = base_port
    print("[Python] UART Discovery thread started.")
    while True:
        glob_pattern = os.path.join(PROJECT_ROOT, "dashboard/data/vfpga_uart_*")
        files = glob.glob(glob_pattern)
        changed = False
        for f in files:
            # Skip if the UART is registered as an external emulation target
            try:
                uart_id = int(f.split('_')[-1])
                if uart_id in excluded_uarts:
                    continue
            except Exception:
                pass

            existing = active_bridges.get(f)
            if existing is None or not existing[0].is_alive():
                port = existing[1] if existing else next_port
                if existing is None:
                    next_port += 1
                t = threading.Thread(target=uart_bridge_thread, args=(f, port), daemon=True)
                t.start()
                active_bridges[f] = (t, port)
                changed = True

        if changed:
            update_uart_map({f: v[1] for f, v in active_bridges.items()})
        time.sleep(0.1)

import subprocess
import signal

def remoteproc_monitor_thread(dts_path):
    print("[Python] remoteproc Monitor thread started.")
    state_file = "/tmp/fbb/sys/class/remoteproc/remoteproc0/state"
    fw_file = "/tmp/fbb/sys/class/remoteproc/remoteproc0/firmware"
    pid_file = "/tmp/fbb/sys/class/remoteproc/remoteproc0/pid"
    
    current_proc = None
    
    while True:
        try:
            if os.path.exists(state_file):
                with open(state_file, "r") as f:
                    state = f.read().strip()
                
                if state == "start":
                    fw_name = ""
                    if os.path.exists(fw_file):
                        with open(fw_file, "r") as f:
                            fw_name = f.read().strip()
                    
                    if not fw_name or fw_name == "none":
                        print("[Python] remoteproc ERROR: No firmware specified!")
                        with open(state_file, "w") as f:
                            f.write("offline\n")
                        time.sleep(0.1)
                        continue
                    
                    mcore_path = ""
                    fw_try1 = f"/tmp/fbb/lib/firmware/{fw_name}"
                    fw_try2 = f"/lib/firmware/{fw_name}"
                    
                    if os.path.exists(fw_try1):
                        mcore_path = fw_try1
                    elif os.path.exists(fw_try2):
                        mcore_path = fw_try2
                    elif fw_name.startswith("/") or fw_name.startswith("."):
                        mcore_path = fw_name
                    else:
                        mcore_path = fw_name

                    existing_pid = 0
                    if os.path.exists(pid_file):
                        with open(pid_file, "r") as f:
                            try:
                                existing_pid = int(f.read().strip())
                            except (ValueError, OSError):
                                pass
                    
                    process_running = False
                    if current_proc is not None:
                        status = current_proc.poll()
                        if status is None:
                            process_running = True
                        else:
                            current_proc.wait()
                            current_proc = None
                    
                    if not process_running and existing_pid > 0:
                        try:
                            os.kill(existing_pid, 0)
                            process_running = True
                        except OSError:
                            pass
                    
                    if not process_running:
                        print(f"[Python] remoteproc: Starting M-Core with FW: {mcore_path}")
                        env = os.environ.copy()
                        env["FBB_MCORE"] = "1"
                        env["LD_PRELOAD"] = os.path.join(PROJECT_ROOT, "libfpgashim.so")
                        if "FBB_SD_DIR" not in env:
                            scenario_dir = os.path.dirname(os.path.abspath(dts_path))
                            env["FBB_SD_DIR"] = os.path.join(scenario_dir, "sd_card")
                        
                        try:
                            current_proc = subprocess.Popen(
                                [mcore_path], 
                                env=env, 
                                stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT,
                                bufsize=1,
                                universal_newlines=True
                            )
                            
                            def forward_output(proc):
                                tty_out = None
                                try:
                                    tty_out = open('/dev/tty', 'w')
                                except Exception:
                                    pass
                                try:
                                    for line in proc.stdout:
                                        sys.stdout.write(line)
                                        sys.stdout.flush()
                                        if tty_out:
                                            try:
                                                tty_out.write(line)
                                                tty_out.flush()
                                            except Exception:
                                                pass
                                except Exception:
                                    pass
                                finally:
                                    if tty_out:
                                        try:
                                            tty_out.close()
                                        except Exception:
                                            pass
                                            
                            t_forward = threading.Thread(target=forward_output, args=(current_proc,), daemon=True)
                            t_forward.start()

                            with open(pid_file, "w") as f:
                                f.write(f"{current_proc.pid}\n")
                            with open(state_file, "w") as f:
                                f.write("running\n")
                            print(f"[Python] remoteproc: M-Core started successfully (PID: {current_proc.pid})")
                        except Exception as e:
                            print(f"[Python] remoteproc ERROR: Failed to execute {mcore_path}: {e}")
                            with open(state_file, "w") as f:
                                f.write("offline\n")
                    else:
                        with open(state_file, "w") as f:
                            f.write("running\n")
                            
                elif state == "stop":
                    existing_pid = 0
                    if os.path.exists(pid_file):
                        with open(pid_file, "r") as f:
                            try:
                                existing_pid = int(f.read().strip())
                            except (ValueError, OSError):
                                pass
                    
                    if existing_pid > 0:
                        print(f"[Python] remoteproc: Stopping M-Core (PID: {existing_pid})...")
                        try:
                            os.kill(existing_pid, signal.SIGTERM)
                            for _ in range(20):
                                try:
                                    os.kill(existing_pid, 0)
                                    time.sleep(0.1)
                                except OSError:
                                    break
                            else:
                                os.kill(existing_pid, signal.SIGKILL)
                        except OSError:
                            pass
                    
                    with open(state_file, "w") as f:
                        f.write("offline\n")
                    with open(pid_file, "w") as f:
                        f.write("\n")
                    current_proc = None
                    print("[Python] remoteproc: M-Core stopped.")
            
        except Exception as e:
            print(f"[Python] remoteproc monitor error: {e}")
            
        time.sleep(0.1)

def main():
    if len(sys.argv) < 2:
        print("Usage: vlogic_controller.py <dts_path>")
        sys.exit(1)
        
    dts_path = sys.argv[1]
    scenario_dir = os.path.dirname(os.path.abspath(dts_path))
    try:
        os.makedirs("/tmp/fbb", exist_ok=True)
        with open("/tmp/fbb_active_scenario", "w") as f_act:
            f_act.write(scenario_dir + "\n")
    except Exception as e:
        print(f"[Python] Warning: Could not write active scenario file: {e}")

    setup_uio_sysfs(dts_path)
    setup_udmabuf_sysfs(dts_path)
    setup_evdev_fifos(dts_path)
    setup_alsa_pipes(dts_path)
    
    # Clean up old virtual UART mapping files to prevent loopback daemons from reading stale PTY names
    glob_pattern = os.path.join(PROJECT_ROOT, "dashboard/data/vfpga_uart_*")
    for old_f in glob.glob(glob_pattern):
        try:
            os.remove(old_f)
        except OSError:
            pass
    
    # Load peripherals early to collect excluded PTY UARTs
    peripherals = get_peripherals_from_dts(dts_path)
    for p in peripherals:
        if p.get('type') == 'uart' and p.get('peripheral_type'):
            excluded_uarts.add(p.get('uart_id'))

    # Start discovery
    t = threading.Thread(target=uart_discovery_thread, daemon=True)
    t.start()

    # Start remoteproc monitor
    t_rproc = threading.Thread(target=remoteproc_monitor_thread, args=(dts_path,), daemon=True)
    t_rproc.start()

    regions = get_shm_info_from_dts(dts_path)
    
    # ジェネレータ側のロジックと合わせる (gen_vfpga.py と同じ計算)
    uio_gpio_devs = [r for r in regions if r.get('is_shm')]
    
    # ボード名: UIO > GPIO > その他SHM > デフォルト
    uio = next((r for r in regions if r.get('is_uio')), None)
    if uio:
        board_name = uio['name']
    else:
        gpio = next((r for r in regions if r.get('is_gpio')), None)
        if gpio:
            board_name = gpio['name']
        else:
            board_name = uio_gpio_devs[0]['name'] if uio_gpio_devs else "vfpga_reg"
    
    # SHMサイズ: 全UIO/GPIOデバイスの物理アドレス範囲をカバー
    if len(uio_gpio_devs) == 0:
        board_size = 1024
    elif len(uio_gpio_devs) == 1:
        board_size = uio_gpio_devs[0]['size']
    else:
        min_addr = min(d['base_addr'] for d in uio_gpio_devs)
        max_end = max(d['base_addr'] + d['size'] for d in uio_gpio_devs)
        board_size = max_end - min_addr

    # Discover PPA plugins (ADR #005)
    discovered_plugins = discover_plugins(scenario_dir)
    if discovered_plugins:
        print(f"[Python] Discovered {len(discovered_plugins)} PPA plugin(s): {', '.join(discovered_plugins.keys())}")

    def find_plugin_for_compat(compat_str):
        import re
        if not compat_str or not discovered_plugins:
            return None
        if compat_str in discovered_plugins:
            return discovered_plugins[compat_str]
        items = re.findall(r'[a-zA-Z0-9_-]+,[a-zA-Z0-9_-]+', compat_str)
        for item in items:
            if item in discovered_plugins:
                return discovered_plugins[item]
        for item in re.findall(r'[a-zA-Z0-9_-]+', compat_str):
            if item in discovered_plugins:
                return discovered_plugins[item]
        return None

    peripheral_processes = []
    for p in peripherals:
        p_type = p.get('type')
        compat = p.get('compatible') if p_type != 'uart' else p.get('peripheral_type')
        
        # 1. Try PPA Discovered Plugin
        plugin_info = find_plugin_for_compat(compat)
        if plugin_info:
            bin_rel = plugin_info['binary']
            bin_path = os.path.join(plugin_info['plugin_dir'], bin_rel) if not os.path.isabs(bin_rel) else bin_rel
            if not os.path.exists(bin_path):
                bin_subpath = os.path.join(plugin_info['plugin_dir'], "bin", os.path.basename(bin_rel))
                if os.path.exists(bin_subpath):
                    bin_path = bin_subpath
                else:
                    # Fallback check in build/bin or /tmp/fbb_build/bin
                    cand_build = os.path.join(PROJECT_ROOT, f"build/bin/{os.path.basename(bin_rel)}")
                    cand_tmp = f"/tmp/fbb_build/bin/{os.path.basename(bin_rel)}"
                    if os.path.exists(cand_build):
                        bin_path = cand_build
                    elif os.path.exists(cand_tmp):
                        bin_path = cand_tmp
            
            # Format default arguments with DTS parameters
            args_template = plugin_info.get('default_args', [])
            formatted_args = []
            for arg in args_template:
                if p_type == 'i2c':
                    arg = arg.replace("{socket_path}", f"/tmp/fbb_i2c_b{p['bus_id']}_a{p['addr']:02x}")
                elif p_type == 'spi':
                    arg = arg.replace("{socket_path}", f"/tmp/fbb_spi_b{p['bus_id']}_c{p['cs']}")
                elif p_type == 'uart':
                    arg = arg.replace("{pts_file}", os.path.join(PROJECT_ROOT, f"dashboard/data/vfpga_uart_{p['uart_id']}"))
                arg = arg.replace("{init_val}", str(p.get('init_val', '0')))
                if "{mock_file}" in arg:
                    raw_mfile = p.get('mock_file')
                    sname = os.path.basename(scenario_dir.rstrip('/'))
                    tmp_dir = f"/tmp/fbb/{sname}"
                    os.makedirs(tmp_dir, exist_ok=True)
                    if raw_mfile:
                        if os.path.isabs(raw_mfile):
                            mfile = raw_mfile
                        else:
                            mfile = os.path.join(tmp_dir, os.path.basename(raw_mfile))
                    else:
                        mfile = os.path.join(tmp_dir, "mock_storage.bin")
                    arg = arg.replace("{mock_file}", mfile)
                formatted_args.append(arg)
                
            if bin_path.endswith('.py'):
                cmd = [sys.executable, bin_path] + formatted_args
            else:
                cmd = [bin_path] + formatted_args
            print(f"[Python] Starting PPA Plugin ({compat}): {' '.join(cmd)}")
            try:
                proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                peripheral_processes.append(proc)
                continue
            except Exception as e:
                print(f"[Python] Error starting PPA plugin for {compat}: {e}")

        print(f"[Python] Warning: No PPA plugin registered for peripheral {p_type}/{compat}")

    path = f"/tmp/{board_name}"
    print(f"[Python] Creating SHM file: {path}, Size: {board_size}")
    
    stop_event = threading.Event()
    def _handle_stop_signal(signum, _frame):
        print(f"\n[Python] Received signal {signum}, stopping Controller...")
        stop_event.set()
    signal.signal(signal.SIGTERM, _handle_stop_signal)
    signal.signal(signal.SIGINT, _handle_stop_signal)

    shm = None
    try:
        # Create or open the file and zero-initialize in place (no O_TRUNC, avoiding SIGBUS
        # if a simulator process mmaps the file concurrently during startup).
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o666)
        os.ftruncate(fd, board_size)
        
        # Mmap it and clear stale state from previous runs
        shm = mmap.mmap(fd, board_size)
        os.close(fd) # The mapping survives the close of the FD
        zero_chunk = b"\x00" * min(board_size, 1024 * 1024)
        pos = 0
        while pos < board_size:
            n = min(len(zero_chunk), board_size - pos)
            shm[pos:pos + n] = zero_chunk[:n]
            pos += n

        print("[Python] Backend is ready. Logic is handled by Verilator/RTL.")
        print("[Python] Press Ctrl+C to stop.")
        
        while not stop_event.is_set():
            stop_event.wait(1.0)
            
    except KeyboardInterrupt:
        print("\n[Python] Stopping Controller...")
    finally:
        print("[Python] Cleaning up virtual peripheral processes...")
        for proc in peripheral_processes:
            try:
                proc.terminate()
                proc.wait(timeout=1)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if shm is not None:
            shm.close()
        # The files in /tmp can stay or be cleaned up by start_lab.sh

if __name__ == "__main__":
    main()
