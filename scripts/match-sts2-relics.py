#!/usr/bin/env python3
"""
《杀戮尖塔2》离线遗物多尺度匹配脚本（向量化 Masked NCC + .npz 缓存 + 遗物行锚定补漏）。

用法示例：
  python scripts/match-sts2-relics.py screenshot.png --debug-out debug.png
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os

# 避免 ThreadPoolExecutor 与 OpenBLAS/MKL/OpenCV 内部线程池互相争抢导致锁竞争
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

from pathlib import Path
import sys
import time
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

cv2.setNumThreads(1)

DEFAULT_MANIFEST = (
    os.environ.get("STS2_RELIC_MANIFEST", "./data/knowledge/sts2/assets/relics/relic_manifest.json")
)
# 4 档紧凑尺度覆盖 32px ~ 85px，精匹配阶段再做多尺度微调
DEFAULT_SCALES = [36, 46, 58, 74]
NORM_SIZE = 24  # 向量化 Masked NCC 归一化模板尺寸（兼顾高速与精匹配精度）


def imread_unicode(path: str) -> np.ndarray | None:
    """支持中文路径读取图像（保留 Alpha 通道）。"""
    data = np.fromfile(path, dtype=np.uint8)
    if data.size == 0:
        return None
    return cv2.imdecode(data, cv2.IMREAD_UNCHANGED)


def imwrite_unicode(path: str, img_bgr: np.ndarray) -> None:
    """支持中文路径写出 PNG 图像。"""
    ext = Path(path).suffix or ".png"
    ok, buf = cv2.imencode(ext, img_bgr)
    if not ok:
        raise RuntimeError(f"图像编码失败: {path}")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    buf.tofile(path)


def choose_scales(img_w: int, img_h: int, custom_scales: str | None) -> list[int]:
    if custom_scales:
        scales = sorted({int(s.strip()) for s in custom_scales.split(",") if s.strip()})
        return [s for s in scales if 16 <= s <= 128]
    max_dim = min(img_w, img_h)
    return [s for s in DEFAULT_SCALES if s < max_dim] or [36]


def load_or_build_template_bank(manifest_path: str) -> dict[str, Any]:
    """
    加载或构建 306 个正式遗物模板库并缓存到 .npz（绑定 manifest sha256）。
    包含：
      - 原始 85x85 BGR 与 Alpha 掩膜（含 3px 轮廓背景环，屏蔽右下角 35% 角标）
      - 归一化 32x32 向量化矩阵 T_norm (N, D), M_bin (N, D), M_inv_n (N,)
    """
    manifest_file = Path(manifest_path)
    manifest_bytes = manifest_file.read_bytes()
    manifest_hash = hashlib.sha256(manifest_bytes).hexdigest()[:16]
    cache_path = manifest_file.parent / f".relic_templates_cache_{NORM_SIZE}.npz"

    if cache_path.exists():
        try:
            data = np.load(cache_path, allow_pickle=False)
            if str(data["manifest_hash"].item()) == manifest_hash:
                return {
                    "meta": json.loads(str(data["meta_json"].item())),
                    "full_bgr": data["full_bgr"],
                    "full_mask": data["full_mask"],
                    "t_norm": data["t_norm"],
                    "m_bin": data["m_bin"],
                    "m_count": data["m_count"],
                    "cache_hit": True,
                }
        except Exception:
            pass

    manifest = json.loads(manifest_bytes.decode("utf-8"))
    relics = manifest.get("relics", [])
    meta_list: list[dict[str, Any]] = []
    full_bgr_list: list[np.ndarray] = []
    full_mask_list: list[np.ndarray] = []
    t_norm_list: list[np.ndarray] = []
    m_bin_list: list[np.ndarray] = []
    m_count_list: list[float] = []

    dim = NORM_SIZE * NORM_SIZE * 3
    for entry in relics:
        png_path = entry.get("png_path", "")
        if not png_path or not os.path.exists(png_path):
            continue
        rgba = imread_unicode(png_path)
        if rgba is None or rgba.ndim != 3 or rgba.shape[2] < 4:
            continue

        h, w = rgba.shape[:2]
        bgr = rgba[:, :, :3].copy()
        alpha = rgba[:, :, 3].copy()
        fg = (alpha > 24).astype(np.uint8) * 255
        dilated_fg = cv2.dilate(fg, np.ones((7, 7), dtype=np.uint8))
        ring = (dilated_fg > 0) & (fg == 0)
        bgr[ring] = (26, 29, 36)
        mask_full = ((fg > 0) | ring).astype(np.uint8) * 255

        # 屏蔽右下角约 35% x 35% 区域的白色计数角标干扰
        mask_full[int(round(h * 0.65)) :, int(round(w * 0.65)) :] = 0
        if int(np.count_nonzero(fg)) < 20:
            continue

        # 预计算 32x32 归一化向量（用于高速向量化 Masked NCC）
        bgr_32 = cv2.resize(bgr, (NORM_SIZE, NORM_SIZE), interpolation=cv2.INTER_AREA).astype(np.float32)
        mask_32 = cv2.resize(mask_full, (NORM_SIZE, NORM_SIZE), interpolation=cv2.INTER_AREA)
        m_bool = (mask_32 >= 128)
        if int(np.count_nonzero(m_bool)) < 16:
            continue
        m_3ch = np.repeat(m_bool[:, :, None], 3, axis=2).reshape(-1).astype(np.float32)
        t_vec = bgr_32.reshape(-1) * m_3ch
        cnt = float(np.sum(m_3ch))
        mean_val = float(np.sum(t_vec)) / cnt
        t_centered = (t_vec - mean_val) * m_3ch
        norm = float(np.sqrt(np.sum(t_centered * t_centered)))
        if norm < 1e-3:
            continue
        t_unit = (t_centered / norm).astype(np.float32)

        meta_list.append(
            {
                "id": entry["id"],
                "name_zhs": entry["name_zhs"],
                "description_zhs": entry.get("description_zhs", ""),
            }
        )
        full_bgr_list.append(cv2.resize(bgr, (85, 85), interpolation=cv2.INTER_AREA) if (h, w) != (85, 85) else bgr)
        full_mask_list.append(cv2.resize(mask_full, (85, 85), interpolation=cv2.INTER_NEAREST) if (h, w) != (85, 85) else mask_full)
        t_norm_list.append(t_unit)
        m_bin_list.append(m_3ch)
        m_count_list.append(cnt)

    full_bgr_arr = np.stack(full_bgr_list, axis=0)
    full_mask_arr = np.stack(full_mask_list, axis=0)
    t_norm_arr = np.stack(t_norm_list, axis=0)
    m_bin_arr = np.stack(m_bin_list, axis=0)
    m_count_arr = np.array(m_count_list, dtype=np.float32)

    try:
        np.savez(
            cache_path,
            manifest_hash=np.array(manifest_hash),
            meta_json=np.array(json.dumps(meta_list, ensure_ascii=False)),
            full_bgr=full_bgr_arr,
            full_mask=full_mask_arr,
            t_norm=t_norm_arr,
            m_bin=m_bin_arr,
            m_count=m_count_arr,
        )
    except Exception:
        pass

    return {
        "meta": meta_list,
        "full_bgr": full_bgr_arr,
        "full_mask": full_mask_arr,
        "t_norm": t_norm_arr,
        "m_bin": m_bin_arr,
        "m_count": m_count_arr,
        "cache_hit": False,
    }


def compute_local_std_map(img_bgr: np.ndarray, ksize: int) -> np.ndarray:
    """用 boxFilter 在 O(1) 时间内计算局部窗口灰度标准差。"""
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    mean = cv2.boxFilter(gray, cv2.CV_32F, (ksize, ksize), borderType=cv2.BORDER_REPLICATE)
    mean_sq = cv2.boxFilter(gray * gray, cv2.CV_32F, (ksize, ksize), borderType=cv2.BORDER_REPLICATE)
    return np.sqrt(np.maximum(0.0, mean_sq - mean * mean))


def same_slot(a: dict[str, Any], b: dict[str, Any]) -> bool:
    ax1, ay1, ax2, ay2 = a["x"], a["y"], a["x"] + a["w"], a["y"] + a["h"]
    bx1, by1, bx2, by2 = b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"]
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    if ix2 > ix1 and iy2 > iy1:
        inter = (ix2 - ix1) * (iy2 - iy1)
        min_area = min(a["w"] * a["h"], b["w"] * b["h"])
        if min_area > 0 and (inter / min_area) >= 0.45:
            return True
    acx, acy = a["x"] + a["w"] * 0.5, a["y"] + a["h"] * 0.5
    bcx, bcy = b["x"] + b["w"] * 0.5, b["y"] + b["h"] * 0.5
    dist = ((acx - bcx) ** 2 + (acy - bcy) ** 2) ** 0.5
    return dist <= 0.72 * max(a["w"], b["w"])


def score_patch_vectorized(
    patch_bgr: np.ndarray,
    target_scale: int,
    rx1: int,
    ry1: int,
    bank: dict[str, Any],
    low_thresh: float,
    min_std: float = 12.0,
) -> list[dict[str, Any]]:
    """
    将候选 ROI 缩放到 NORM_SIZE 对应的步长坐标系，用 3 次 BLAS 矩阵乘法
    一次性算出 ROI 内所有滑窗位置对全部 306 个遗物模板的精确 Masked NCC。
    """
    ph, pw = patch_bgr.shape[:2]
    if ph < target_scale or pw < target_scale:
        return []

    ratio = NORM_SIZE / float(target_scale)
    nh = max(NORM_SIZE, int(round(ph * ratio)))
    nw = max(NORM_SIZE, int(round(pw * ratio)))
    interp = cv2.INTER_AREA if ratio < 1.0 else cv2.INTER_LINEAR
    norm_patch = cv2.resize(patch_bgr, (nw, nh), interpolation=interp).astype(np.float32)

    # sliding_window_view: (oh, ow, NORM_SIZE, NORM_SIZE, 3) -> (K, 3072)
    oh = nh - NORM_SIZE + 1
    ow = nw - NORM_SIZE + 1
    windows = np.lib.stride_tricks.sliding_window_view(norm_patch, (NORM_SIZE, NORM_SIZE, 3))
    P = windows.reshape(oh * ow, -1)  # (K, D)
    P_sq = P * P

    T_norm = bank["t_norm"]  # (N, D)
    M_bin = bank["m_bin"]    # (N, D)
    m_cnt = bank["m_count"]  # (N,)

    # 3 次 BLAS 矩阵乘法完成全部 (K, N) Masked NCC
    num = P @ T_norm.T          # (K, N)
    sum_p = P @ M_bin.T         # (K, N)
    sum_p2 = P_sq @ M_bin.T     # (K, N)
    var_p = np.maximum(0.0, sum_p2 - (sum_p * sum_p) / m_cnt[None, :])
    std_p = np.sqrt(var_p / m_cnt[None, :])
    denom = np.sqrt(var_p)

    valid = (denom > 1e-3) & (std_p >= min_std)
    scores = np.where(valid, num / np.maximum(denom, 1e-6), -1.0)

    # 每个模板取该 ROI 内的最高得分位置
    best_k = np.argmax(scores, axis=0)  # (N,)
    best_s = scores[best_k, np.arange(scores.shape[1])]

    hits: list[dict[str, Any]] = []
    for tid in np.where(best_s >= low_thresh)[0].tolist():
        sc = float(best_s[tid])
        if sc > 1.0001:
            continue
        k_idx = int(best_k[tid])
        wy, wx = divmod(k_idx, ow)
        hits.append(
            {
                "tpl_idx": tid,
                "x": rx1 + int(round(wx / ratio)),
                "y": ry1 + int(round(wy / ratio)),
                "w": target_scale,
                "h": target_scale,
                "score": min(1.0, sc),
            }
        )
    return hits


def cluster_hits(raw_hits: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not raw_hits:
        return []
    raw_hits.sort(key=lambda h: h["score"], reverse=True)
    clusters: list[dict[str, Any]] = []
    for hit in raw_hits:
        placed = False
        for cl in clusters:
            if same_slot(cl["anchor"], hit):
                tid = hit["tpl_idx"]
                prev = cl["by_relic"].get(tid)
                if prev is None or hit["score"] > prev["score"]:
                    cl["by_relic"][tid] = hit
                placed = True
                break
        if not placed:
            clusters.append({"anchor": hit, "by_relic": {hit["tpl_idx"]: hit}})
    return clusters


def finalize_detections(
    clusters: list[dict[str, Any]],
    templates_meta: list[dict[str, Any]],
    high_thresh: float,
    margin_thresh: float,
) -> list[dict[str, Any]]:
    detections: list[dict[str, Any]] = []
    for cl in clusters:
        ranked = sorted(cl["by_relic"].values(), key=lambda h: h["score"], reverse=True)
        top1 = ranked[0]
        top2 = ranked[1] if len(ranked) > 1 else None
        gap = top1["score"] - (top2["score"] if top2 else 0.0)
        is_matched = top1["score"] >= high_thresh and (top2 is None or gap >= margin_thresh)
        candidates = [
            {
                "id": templates_meta[h["tpl_idx"]]["id"],
                "name_zhs": templates_meta[h["tpl_idx"]]["name_zhs"],
                "score": round(h["score"], 4),
            }
            for h in ranked[:3]
        ]
        item: dict[str, Any] = {
            "status": "matched" if is_matched else "ambiguous",
            "box": {"x": top1["x"], "y": top1["y"], "w": top1["w"], "h": top1["h"]},
            "score": round(top1["score"], 4),
        }
        if is_matched:
            item["id"] = candidates[0]["id"]
            item["name_zhs"] = candidates[0]["name_zhs"]
        else:
            item["candidates"] = candidates
        detections.append(item)

    median_h = float(np.median([d["box"]["h"] for d in detections])) if detections else 48.0
    row_unit = max(24.0, median_h * 0.65)
    detections.sort(key=lambda d: (round((d["box"]["y"] + d["box"]["h"] * 0.5) / row_unit), d["box"]["x"]))
    return detections


def apply_row_anchoring_and_gap_fill(
    img_bgr: np.ndarray,
    clusters: list[dict[str, Any]],
    bank: dict[str, Any],
    high_thresh: float,
    low_thresh: float,
    margin_thresh: float,
) -> list[dict[str, Any]]:
    """
    当检测到 >=3 个高置信绿框时：
      1. 聚类出水平遗物行并估算标准尺度 row_s 与网格步长 dx；
      2. 过滤掉遗物行包络区域外（地图/卡牌/顶部杂项）的低分黄框误报；
      3. 对行内间隙及左右两端潜在空位，绕过粗筛直接以 row_s±2 运行全 306 模板向量化精匹配补漏。
    """
    img_h, img_w = img_bgr.shape[:2]
    # 先找出所有绿框作为锚点
    anchors: list[dict[str, Any]] = []
    for cl in clusters:
        ranked = sorted(cl["by_relic"].values(), key=lambda h: h["score"], reverse=True)
        top1 = ranked[0]
        top2 = ranked[1] if len(ranked) > 1 else None
        if top1["score"] >= high_thresh and (top2 is None or top1["score"] - top2["score"] >= margin_thresh):
            anchors.append(top1)

    if len(anchors) < 3:
        # 少于 3 个遗物（开局/单遗物特写）时回退常规高阈值过滤防误报
        fallback_thresh = max(low_thresh, 0.72)
        return [
            cl for cl in clusters
            if max(h["score"] for h in cl["by_relic"].values()) >= fallback_thresh
        ]

    # 按中心 Y 聚类成遗物行
    median_s = float(np.median([a["h"] for a in anchors]))
    anchors_sorted = sorted(anchors, key=lambda a: a["y"] + a["h"] * 0.5)
    rows: list[list[dict[str, Any]]] = []
    for a in anchors_sorted:
        cy = a["y"] + a["h"] * 0.5
        if not rows or abs(cy - float(np.mean([x["y"] + x["h"] * 0.5 for x in rows[-1]]))) > median_s * 0.65:
            rows.append([a])
        else:
            rows[-1].append(a)

    # 过滤掉只有 1 个孤立点的伪行（除非没有别的>=2点的行）
    valid_rows = [r for r in rows if len(r) >= 2] or rows

    # 计算每行的标准尺度 row_s、中心 Y 与网格步长 dx
    row_infos: list[dict[str, Any]] = []
    all_spacings: list[float] = []
    for r in valid_rows:
        r.sort(key=lambda a: a["x"])
        row_s = int(round(float(np.median([a["w"] for a in r]))))
        row_cy = float(np.median([a["y"] + a["h"] * 0.5 for a in r]))
        for i in range(1, len(r)):
            dist = (r[i]["x"] + r[i]["w"] * 0.5) - (r[i - 1]["x"] + r[i - 1]["w"] * 0.5)
            if 0.9 * row_s <= dist <= 1.7 * row_s:
                all_spacings.append(dist)
        row_infos.append({"anchors": r, "row_s": row_s, "row_cy": row_cy})

    global_dx = float(np.median(all_spacings)) if all_spacings else median_s * 1.18

    # 1. 去噪：仅保留落在任意有效遗物行包络区域内的候选框（或自身达到极高置信度 >= 0.85 的绿框）
    kept_clusters: list[dict[str, Any]] = []
    for cl in clusters:
        a = cl["anchor"]
        acx = a["x"] + a["w"] * 0.5
        acy = a["y"] + a["h"] * 0.5
        best_sc = max(h["score"] for h in cl["by_relic"].values())
        in_row = False
        for info in row_infos:
            rs = info["row_s"]
            min_x = info["anchors"][0]["x"] - global_dx * 2.5
            max_x = info["anchors"][-1]["x"] + info["anchors"][-1]["w"] + global_dx * 2.5
            if abs(acy - info["row_cy"]) <= rs * 0.65 and min_x <= acx <= max_x:
                in_row = True
                break
        if in_row or best_sc >= 0.86:
            kept_clusters.append(cl)

    # 2. 网格补空位：沿每个遗物行的中心线按步长 dx 扫描间隙与左右两端最多 2 格
    std_full = compute_local_std_map(img_bgr, max(12, int(round(median_s * 0.7))))
    gap_hits: list[dict[str, Any]] = []
    gap_thresh = min(low_thresh, 0.64)

    for info in row_infos:
        rs = info["row_s"]
        cy = info["row_cy"]
        r_anchors = info["anchors"]
        # 收集候选空位中心 X：间隙 + 左端 2 格 + 右端 2 格
        probe_cxs: list[float] = []
        first_cx = r_anchors[0]["x"] + r_anchors[0]["w"] * 0.5
        last_cx = r_anchors[-1]["x"] + r_anchors[-1]["w"] * 0.5
        for step in (1, 2):
            probe_cxs.append(first_cx - step * global_dx)
            probe_cxs.append(last_cx + step * global_dx)
        for i in range(1, len(r_anchors)):
            c1 = r_anchors[i - 1]["x"] + r_anchors[i - 1]["w"] * 0.5
            c2 = r_anchors[i]["x"] + r_anchors[i]["w"] * 0.5
            n_missing = int(round((c2 - c1) / global_dx)) - 1
            if 1 <= n_missing <= 4:
                step_dx = (c2 - c1) / (n_missing + 1)
                for k in range(1, n_missing + 1):
                    probe_cxs.append(c1 + k * step_dx)

        for pcx in probe_cxs:
            ix, iy = int(round(pcx)), int(round(cy))
            if ix < rs // 2 or ix >= img_w - rs // 2 or iy < rs // 2 or iy >= img_h - rs // 2:
                continue
            # 若该格位已被现有高分框（score >= 0.72）覆盖则跳过
            probe_box = {"x": ix - rs // 2, "y": iy - rs // 2, "w": rs, "h": rs}
            if any(same_slot(probe_box, cl["anchor"]) and max(h["score"] for h in cl["by_relic"].values()) >= 0.72 for cl in kept_clusters):
                continue
            if float(std_full[iy, ix]) < 12.0:
                continue
            pad = max(10, int(round(rs * 0.25)))
            rx1 = max(0, probe_box["x"] - pad)
            ry1 = max(0, probe_box["y"] - pad)
            rx2 = min(img_w, probe_box["x"] + rs + pad)
            ry2 = min(img_h, probe_box["y"] + rs + pad)
            patch = img_bgr[ry1:ry2, rx1:rx2]
            for s in sorted({max(20, rs - 2), rs, min(90, rs + 2)}):
                gap_hits.extend(score_patch_vectorized(patch, s, rx1, ry1, bank, gap_thresh, min_std=10.0))

    if gap_hits:
        for hit in gap_hits:
            placed = False
            for cl in kept_clusters:
                if same_slot(cl["anchor"], hit):
                    tid = hit["tpl_idx"]
                    prev = cl["by_relic"].get(tid)
                    if prev is None or hit["score"] > prev["score"]:
                        cl["by_relic"][tid] = hit
                    placed = True
                    break
            if not placed:
                kept_clusters.append({"anchor": hit, "by_relic": {hit["tpl_idx"]: hit}})

    return kept_clusters


def draw_debug_image(img_bgr: np.ndarray, detections: list[dict[str, Any]], out_path: str) -> None:
    pil_img = Image.fromarray(cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB))
    draw = ImageDraw.Draw(pil_img)

    font = None
    for font_path in [
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/msyhbd.ttc",
        "C:/Windows/Fonts/simhei.ttf",
    ]:
        if os.path.exists(font_path):
            font = ImageFont.truetype(font_path, 14)
            break
    if font is None:
        font = ImageFont.load_default()

    for det in detections:
        b = det["box"]
        x1, y1, x2, y2 = b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"]
        matched = det["status"] == "matched"
        color = (0, 220, 80) if matched else (255, 200, 0)
        label = (
            f"{det['name_zhs']} {det['score']:.2f}"
            if matched
            else f"?{det['candidates'][0]['name_zhs']} {det['score']:.2f}"
        )
        draw.rectangle([x1, y1, x2, y2], outline=color, width=2)
        tb = draw.textbbox((x1, max(0, y1 - 18)), label, font=font)
        draw.rectangle([tb[0] - 2, tb[1] - 1, tb[2] + 2, tb[3] + 1], fill=color)
        draw.text((x1, max(0, y1 - 18)), label, fill=(0, 0, 0), font=font)

    out_bgr = cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)
    imwrite_unicode(out_path, out_bgr)


def match_screenshot(
    image_path: str,
    manifest_path: str = DEFAULT_MANIFEST,
    scales_arg: str | None = None,
    high_thresh: float = 0.78,
    low_thresh: float = 0.68,
    margin_thresh: float = 0.05,
    workers: int | None = None,
    debug_out: str | None = None,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    raw_img = imread_unicode(image_path)
    if raw_img is None:
        raise FileNotFoundError(f"无法读取截图: {image_path}")
    img_bgr = raw_img[:, :, :3] if raw_img.ndim == 3 and raw_img.shape[2] >= 3 else cv2.cvtColor(raw_img, cv2.COLOR_GRAY2BGR)
    orig_h, orig_w = img_bgr.shape[:2]
    # 大图保护：宽度 > 1280px 先等比缩放到 1280px 宽，保证线上耗时稳定 < 2s
    if orig_w > 1280:
        scale_down = 1280.0 / float(orig_w)
        img_bgr = cv2.resize(
            img_bgr,
            (1280, max(1, int(round(orig_h * scale_down)))),
            interpolation=cv2.INTER_AREA,
        )
    img_h, img_w = img_bgr.shape[:2]

    scales = choose_scales(img_w, img_h, scales_arg)

    t_prep0 = time.perf_counter()
    bank = load_or_build_template_bank(manifest_path)
    t_prep_ms = (time.perf_counter() - t_prep0) * 1000.0

    # 第一阶段：自适应降采样灰度图无 mask FFT 极速粗筛（<=1280px 用 0.5x，大图用 0.42x 保细线条召回）
    t_coarse0 = time.perf_counter()
    coarse_scale = 0.5 if max(img_w, img_h) <= 1280 else 0.42
    img_coarse_bgr = (
        cv2.resize(img_bgr, (int(round(img_w * coarse_scale)), int(round(img_h * coarse_scale))), interpolation=cv2.INTER_AREA)
        if coarse_scale != 1.0
        else img_bgr
    )
    img_coarse = cv2.cvtColor(img_coarse_bgr, cv2.COLOR_BGR2GRAY)
    ch, cw = img_coarse.shape[:2]
    bg_gray = int(np.median(img_coarse))
    coarse_thresh = 0.48

    std_maps = {s: compute_local_std_map(img_coarse_bgr, max(8, int(round(s * coarse_scale)))) for s in scales}
    full_bgr = bank["full_bgr"]
    full_mask = bank["full_mask"]
    num_tpl = len(bank["meta"])
    full_gray = np.array([cv2.cvtColor(full_bgr[i], cv2.COLOR_BGR2GRAY) for i in range(num_tpl)], dtype=np.uint8)

    coarse_tasks: list[tuple[int, int, np.ndarray]] = []
    for s in scales:
        cs = max(12, int(round(s * coarse_scale)))
        if cs >= ch or cs >= cw:
            continue
        for tid in range(num_tpl):
            ctpl = cv2.resize(full_gray[tid], (cs, cs), interpolation=cv2.INTER_AREA)
            cmask = cv2.resize(full_mask[tid], (cs, cs), interpolation=cv2.INTER_NEAREST)
            filled = np.where(cmask > 0, ctpl, bg_gray).astype(np.uint8)
            coarse_tasks.append((s, tid, filled))

    max_workers = workers or min(16, (os.cpu_count() or 4) * 2)

    def run_coarse(batch: list[tuple[int, int, np.ndarray]]) -> list[dict[str, Any]]:
        hits: list[dict[str, Any]] = []
        for s, tid, filled in batch:
            cs = filled.shape[0]
            res = cv2.matchTemplate(img_coarse, filled, cv2.TM_CCOEFF_NORMED)
            clean = np.where(np.isfinite(res), res, -1.0)
            if float(np.max(clean)) < coarse_thresh:
                continue
            k = max(5, cs // 3) | 1
            dilated = cv2.dilate(clean, np.ones((k, k), dtype=np.uint8))
            sm = std_maps[s]
            rh, rw = clean.shape[:2]
            cy_idx = np.clip(np.arange(rh) + cs // 2, 0, sm.shape[0] - 1)
            cx_idx = np.clip(np.arange(rw) + cs // 2, 0, sm.shape[1] - 1)
            cond = (clean >= coarse_thresh) & (clean >= dilated - 1e-6) & (sm[np.ix_(cy_idx, cx_idx)] >= 10.0)
            ys, xs = np.where(cond)
            for y, x in zip(ys.tolist(), xs.tolist()):
                sc = float(clean[y, x])
                if sc <= 1.0001:
                    hits.append(
                        {
                            "tpl_idx": tid,
                            "x": int(round(x / coarse_scale)),
                            "y": int(round(y / coarse_scale)),
                            "w": s,
                            "h": s,
                            "score": sc,
                        }
                    )
        return hits

    chunk = max(1, (len(coarse_tasks) + max_workers - 1) // max_workers)
    coarse_hits: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        for part in pool.map(run_coarse, [coarse_tasks[i : i + chunk] for i in range(0, len(coarse_tasks), chunk)]):
            coarse_hits.extend(part)

    coarse_hits.sort(key=lambda h: h["score"], reverse=True)
    rois: list[dict[str, Any]] = []
    for h in coarse_hits:
        if not any(same_slot(r, h) for r in rois):
            rois.append(h)
        if len(rois) >= 60:
            break
    t_coarse_ms = (time.perf_counter() - t_coarse0) * 1000.0

    # 第二阶段：向量化 Masked NCC 精匹配
    t_fine0 = time.perf_counter()

    def run_fine(roi: dict[str, Any]) -> list[dict[str, Any]]:
        pad = max(12, int(round(roi["w"] * 0.28)))
        rx1 = max(0, roi["x"] - pad)
        ry1 = max(0, roi["y"] - pad)
        rx2 = min(img_w, roi["x"] + roi["w"] + pad)
        ry2 = min(img_h, roi["y"] + roi["h"] + pad)
        patch = img_bgr[ry1:ry2, rx1:rx2]
        w0 = roi["w"]
        # 只在无有效行锚点时多加一个相邻大尺度，避免大图标被小误报框吞掉
        cand_scales = sorted({s for s in (w0 - 4, w0, w0 + 4, int(round(w0 * 1.35))) if 24 <= s <= 92})
        hits: list[dict[str, Any]] = []
        for s in cand_scales:
            hits.extend(score_patch_vectorized(patch, s, rx1, ry1, bank, low_thresh, min_std=12.0))
        return hits

    raw_hits: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        for part in pool.map(run_fine, rois):
            raw_hits.extend(part)
    t_fine_ms = (time.perf_counter() - t_fine0) * 1000.0

    # 第三阶段：NMS 聚簇 + 行锚定去噪与网格补漏
    t_row0 = time.perf_counter()
    clusters = cluster_hits(raw_hits)
    refined_clusters = apply_row_anchoring_and_gap_fill(
        img_bgr, clusters, bank, high_thresh, low_thresh, margin_thresh,
    )
    detections = finalize_detections(refined_clusters, bank["meta"], high_thresh, margin_thresh)
    t_row_ms = (time.perf_counter() - t_row0) * 1000.0

    if debug_out:
        draw_debug_image(img_bgr, detections, debug_out)

    total_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "image": image_path,
        "image_size": {"width": img_w, "height": img_h},
        "scales": scales,
        "template_count": num_tpl,
        "cache_hit": bank["cache_hit"],
        "roi_count": len(rois),
        "timing_ms": {
            "template_prep_ms": round(t_prep_ms, 1),
            "coarse_ms": round(t_coarse_ms, 1),
            "fine_ms": round(t_fine_ms, 1),
            "row_refine_ms": round(t_row_ms, 1),
            "total": round(total_ms, 1),
        },
        "matched_count": sum(1 for d in detections if d["status"] == "matched"),
        "ambiguous_count": sum(1 for d in detections if d["status"] == "ambiguous"),
        "detections": detections,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="《杀戮尖塔2》离线遗物多尺度模板匹配")
    parser.add_argument("image", help="输入截图路径")
    parser.add_argument("--manifest", default=DEFAULT_MANIFEST, help="relic_manifest.json 路径")
    parser.add_argument("--debug-out", default=None, help="可选：输出带检测框的标注图路径")
    parser.add_argument("--scales", default=None, help="可选：自定义像素尺度列表，如 36,44,54,66,80")
    parser.add_argument("--high-thresh", type=float, default=0.78, help="高置信度阈值（默认 0.78）")
    parser.add_argument("--low-thresh", type=float, default=0.68, help="灰区最低阈值（默认 0.68）")
    parser.add_argument("--margin-thresh", type=float, default=0.05, help="Top-1 领先 Top-2 最小分差（默认 0.05）")
    parser.add_argument("--workers", type=int, default=None, help="并发线程数")
    parser.add_argument("--json-only", action="store_true", help="只向 stdout 输出紧凑单行 JSON（供外部程序解析）")
    args = parser.parse_args()

    result = match_screenshot(
        image_path=args.image,
        manifest_path=args.manifest,
        scales_arg=args.scales,
        high_thresh=args.high_thresh,
        low_thresh=args.low_thresh,
        margin_thresh=args.margin_thresh,
        workers=args.workers,
        debug_out=args.debug_out,
    )
    payload = json.dumps(result, ensure_ascii=False, indent=None if args.json_only else 2)
    sys.stdout.buffer.write((payload + "\n").encode("utf-8"))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
