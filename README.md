# E:\pcb — 工作区

## 目录

```
E:\pcb\
├── README.md          # 本文件
└── toolchain\         # 从 ble_antilost 提取的 EDA 自动化脚本（16 个文件）
    ├── README.md      # 工具清单：每个脚本干什么、依赖、跑起来的门槛
    ├── MANIFEST.sha256# 来源与逐文件 SHA256，可校验完整性
    ├── pcb\           # 12 个 KiCad pcbnew API 脚本（摆位/换封装/布线/撕线重布/铺铜）
    ├── sch\           # 1 个原理图 S-expression 文本手术脚本
    └── firmware\      # 3 个固件小工具（wav2c / merge_hex / setup.bat）
```

## 状态

- **2026-12-05** 从 `F:\Dev\新建文件夹\ble_antilost` 提取工具链，16/16 文件字节一致。
- 当前 `toolchain/pcb/` 不可运行 —— 本机未安装 KiCad，而 `pcbnew` 只能由 KiCad 自带 Python 提供。
- 所有脚本的工程路径都硬编码指向来源工程，迁入本工作区后需先改路径常量。

详见 [`toolchain/README.md`](toolchain/README.md)。
