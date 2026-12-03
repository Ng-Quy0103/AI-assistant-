import hashlib
import socket
import struct
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
ORIG_BIN = ROOT / "Firmware_v2.0.2_bread-compact-wifi-lcd-240x240.bin"
OUT_BIN = ROOT / "Firmware_v2.0.2_AI_MCP_READY_bread-compact-wifi-lcd-240x240.bin"
DATA_DIR = Path(__file__).resolve().parent.parent / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)

IDF_PYTHON = Path(r"C:\Espressif\tools\python\v5.5.6\venv\Scripts\python.exe")
NVS_GEN = Path(r"C:\Espressif\v5.5.6\esp-idf\components\nvs_flash\nvs_partition_generator\nvs_partition_gen.py")


def detect_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def main():
    if not ORIG_BIN.exists() or not IDF_PYTHON.exists() or not NVS_GEN.exists():
        return

    lan_ip = detect_lan_ip()
    if lan_ip.startswith("127."):
        return

    full_ota_url = f"http://{lan_ip}:8000/xiaozhi/ota/"
    rom_url_bytes = f"http://{lan_ip}:8000/xiaozhi/ota".encode("ascii")
    if len(rom_url_bytes) > 37:
        rom_url_bytes = f"http://{lan_ip}:8000/ota/".encode("ascii")

    # Kiểm tra nếu OUT_BIN đã khớp sẵn IP hiện tại thì không cần ghi lại
    if OUT_BIN.exists():
        existing = OUT_BIN.read_bytes()
        if full_ota_url.encode("ascii") in existing[0x9000:0xD000]:
            return

    nvs_csv = DATA_DIR / "_tmp_nvs.csv"
    nvs_bin = DATA_DIR / "_tmp_nvs.bin"
    nvs_csv.write_text(
        "key,type,encoding,value\n"
        "wifi,namespace,,\n"
        f"ota_url,data,string,{full_ota_url}\n",
        encoding="utf-8",
    )
    subprocess.check_call(
        [str(IDF_PYTHON), str(NVS_GEN), "generate", str(nvs_csv), str(nvs_bin), "0x4000"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    nvs_bytes = nvs_bin.read_bytes()
    nvs_csv.unlink(missing_ok=True)
    nvs_bin.unlink(missing_ok=True)

    full = bytearray(ORIG_BIN.read_bytes())
    app_part = bytearray(full[0x20000:0x410000])

    seg_count = app_part[1]
    offset = 24
    xor_state = 0xEF
    old_rom_str = b"https://api.tenclass.net/xiaozhi/ota/\x00"
    new_rom_str = rom_url_bytes + b"\x00" * (len(old_rom_str) - len(rom_url_bytes))

    for _ in range(seg_count):
        _, seg_len = struct.unpack_from("<II", app_part, offset)
        data_start = offset + 8
        data_end = data_start + seg_len
        seg_data = bytes(app_part[data_start:data_end])
        if old_rom_str in seg_data:
            seg_data = seg_data.replace(old_rom_str, new_rom_str)
            app_part[data_start:data_end] = seg_data
        for b in seg_data:
            xor_state ^= b
        offset = data_end

    padded_end = (offset + 1 + 15) & ~15
    app_part[padded_end - 1] = xor_state
    app_part[padded_end : padded_end + 32] = hashlib.sha256(bytes(app_part[0:padded_end])).digest()

    full[0x9000:0xD000] = nvs_bytes
    full[0x20000:0x410000] = app_part
    OUT_BIN.write_bytes(full)
    print(f"[Firmware Sync] Da dong bo dia chi {full_ota_url} vao {OUT_BIN.name}")


if __name__ == "__main__":
    main()
