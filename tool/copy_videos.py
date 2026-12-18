#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把源目录下的视频平铺汇总到目标目录，重命名为「父目录名-序号.扩展名」。

规则：
- 仅处理视频扩展名（wmv/mp4/avi/mkv/rmvb/mov/3gp/ts/flv，不区分大小写）
- 前缀 = 文件直接父目录名（最内层目录名）
- 组内按文件名自然排序（Video 2 排在 Video 10 前），依次编 -1、-2…
- 目标名若已被占用（目标目录已有同名文件，或本次已分配），自动往后顺延编号
  （-2、-3…），绝不覆盖

用法：
    python copy_videos.py SRC DST                # 预览模式，只打印映射表
    python copy_videos.py SRC DST --run          # 真正执行复制
    python copy_videos.py SRC DST --run --move   # 改为移动（原文件会被移走）
"""
import argparse
import os
import re
import shutil
import sys
from pathlib import Path

VIDEO_EXTS = {".wmv", ".mp4", ".avi", ".mkv", ".rmvb", ".mov", ".3gp", ".ts", ".flv"}


def natural_key(s):
    """自然排序键：数字段按数值比较，文本段忽略大小写。"""
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


def collect_videos(src):
    files = []
    for root, _dirs, names in os.walk(src):
        for name in names:
            p = Path(root) / name
            if p.suffix.lower() in VIDEO_EXTS:
                files.append(p)
    return files


def build_mapping(files, src, dst):
    """按父目录分组、组内自然排序，生成 (源路径, 目标文件名) 列表。

    目标名被占用时自动顺延编号。返回 (mapping, bumped)，bumped 记录发生顺延的条目。
    """
    groups = {}
    for f in files:
        groups.setdefault(f.parent.name, []).append(f)

    # Windows 文件系统不区分大小写，统一按小写比较
    taken = {n.lower() for n in os.listdir(dst)} if dst.is_dir() else set()

    mapping, bumped = [], []
    for prefix in sorted(groups, key=natural_key):
        ordered = sorted(groups[prefix], key=lambda p: natural_key(p.name))
        n = 1
        for idx, f in enumerate(ordered, start=1):
            # 整组共享编号（不分扩展名）；目标名被占用则顺延
            while f"{prefix}-{n}{f.suffix}".lower() in taken:
                n += 1
            target = f"{prefix}-{n}{f.suffix}"
            if n > idx:  # 编号比自然位置靠后 => 因重名被顺延
                bumped.append((os.path.relpath(f, src), target))
            taken.add(target.lower())
            mapping.append((f, target))
            n += 1
    return mapping, bumped


def main():
    ap = argparse.ArgumentParser(description="视频汇总（默认预览，--run 才真正执行）")
    ap.add_argument("src", type=Path, help="源目录（递归查找视频）")
    ap.add_argument("dst", type=Path, help="目标目录（平铺输出）")
    ap.add_argument("--run", action="store_true", help="真正执行复制/移动")
    ap.add_argument("--move", action="store_true", help="用移动代替复制（原文件会被移走）")
    args = ap.parse_args()
    SRC, DST = args.src, args.dst

    if not SRC.is_dir():
        sys.exit(f"源目录不存在: {SRC}")

    files = collect_videos(SRC)
    mapping, bumped = build_mapping(files, SRC, DST)
    action = "移动" if args.move else "复制"

    print(f"源目录: {SRC}")
    print(f"目标目录: {DST}")
    print(f"共发现视频文件 {len(files)} 个，模式: {action}")
    if bumped:
        print(f"\n注意: {len(bumped)} 个目标名已被占用，编号已顺延:")
        for rel, t in bumped:
            print(f"   [顺延] {rel} -> {t}")

    mode = f"执行{action}" if args.run else "预览模式（加 --run 参数才会真正执行）"
    print(f"\n=== {mode} ===")
    for src, target in mapping:
        rel = os.path.relpath(src, SRC)
        print(f"{rel}  ->  {target}")

    if args.run:
        DST.mkdir(parents=True, exist_ok=True)
        planned_total = sum(s.stat().st_size for s, _ in mapping)  # 先算源总大小（移动后源文件就没了）
        op = shutil.move if args.move else shutil.copy2
        done = failed = 0
        for src, target in mapping:
            try:
                op(src, DST / target)
                done += 1
            except (OSError, shutil.Error) as e:
                failed += 1
                print(f"[失败] {src} -> {target}: {e}", file=sys.stderr)

        dest_files = [p for p in DST.iterdir() if p.is_file()]
        total = sum(p.stat().st_size for p in dest_files)
        print("\n=== 结果 ===")
        print(f"{action}成功 {done} / 失败 {failed}")
        print(f"源视频总大小: {planned_total:,} 字节 ({planned_total / 1024**3:.2f} GiB)")
        print(f"目标目录现有 {len(dest_files)} 个文件，共 {total:,} 字节 ({total / 1024**3:.2f} GiB)")
    else:
        print(f"\n统计: 总计 {len(files)} | 计划{action} {len(mapping)} | 顺延编号 {len(bumped)}（未写入任何文件）")


if __name__ == "__main__":
    main()