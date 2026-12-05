"""merge_hex.py — 离线合并多个已寻址 Intel HEX 为单文件。

用法: python merge_hex.py <输出.hex> <输入1.hex> <输入2.hex> ...
等价官方 mergehex（各段地址互不重叠时记录级合并）。
"""
import sys
from intelhex import IntelHex


def main() -> int:
    if len(sys.argv) < 4:
        print("usage: merge_hex.py out.hex in1.hex in2.hex [...]", file=sys.stderr)
        return 2
    out = IntelHex()
    for f in sys.argv[2:]:
        h = IntelHex(f)
        # 各段起始地址记录不同会让 merge 拒绝；编程器不需要该记录，统一剥离
        h.start_addr = None
        out.merge(h)
    out.write_hex_file(sys.argv[1])
    print("merged ->", sys.argv[1])
    return 0


if __name__ == "__main__":
    sys.exit(main())
