#!/usr/bin/env python3
"""
bench/charts.py - render light + dark SVG (and PNG when rasterizer available)
charts for nodehttp 1.9.2 vs Node.js HTTP/WebSocket rivals and 1.9.1 evolution.

Visual style matches holyWisp/bench/http_charts.py: 960px width, system font stack,
4px rounded data-end horizontal bars, CSS variable light/dark palettes, and crisp
colorblind-safe categorical colors.
"""
import argparse
import html
import json
import math
import pathlib
import re
import shutil
import subprocess
import sys

LIGHT = {
    "s1": "#2a78d6",  # nodehttp 1.9.2 (custom)
    "s2": "#eb6834",  # node:http / ws / 1.9.1 baseline
    "s3": "#1baf7a",  # fastify / nodehttp 1.9.2 (native)
    "s4": "#8b5cf6",  # hono
    "s5": "#d97706",  # express
    "surface": "#fcfcfb",
    "ink": "#0b0b0b",
    "ink2": "#52514e",
    "muted": "#898781",
    "grid": "#e1e0d9",
    "axis": "#c3c2b7",
}
DARK = {
    "s1": "#3987e5",
    "s2": "#d95926",
    "s3": "#199e70",
    "s4": "#a78bfa",
    "s5": "#f59e0b",
    "surface": "#1a1a19",
    "ink": "#f0efec",
    "ink2": "#c3c2b7",
    "muted": "#898781",
    "grid": "#2c2c2a",
    "axis": "#383835",
}
THEMES = {"light": LIGHT, "dark": DARK}
FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif'


def esc(s):
    return html.escape(str(s), quote=True)


def nice_ticks(vmax, n=5):
    if vmax <= 0:
        return [0, 1]
    raw = vmax / n
    mag = 10 ** math.floor(math.log10(raw))
    step = mag
    for m in (1, 2, 2.5, 5, 10):
        step = m * mag
        if vmax / step <= n:
            break
    ticks = []
    t = 0.0
    while t <= vmax + 1e-9:
        ticks.append(round(t, 6))
        t += step
    if ticks[-1] < vmax:
        ticks.append(round(t, 6))
    return ticks


def tick_label(v, ticks):
    if max(ticks) >= 10000:
        return f"{v / 1000:g}K" if v else "0"
    return f"{v:,.0f}" if float(v).is_integer() else f"{v:g}"


def fmt_val(v, digits=0, suffix=""):
    if v is None:
        return "n/a"
    s = f"{v:,.0f}" if digits == 0 else f"{v:,.{digits}f}"
    return f"{s}{suffix}"


def rounded_bar_path(x, y, bw, bh, r=4.0):
    r = min(r, bw / 2.0, bh / 2.0)
    return (
        f"M{x:.1f},{y:.1f} H{x + bw - r:.1f} Q{x + bw:.1f},{y:.1f} {x + bw:.1f},{y + r:.1f} "
        f"V{y + bh - r:.1f} Q{x + bw:.1f},{y + bh:.1f} {x + bw - r:.1f},{y + bh:.1f} H{x:.1f} Z"
    )


def render_grouped_bars_h(
    title,
    subtitle,
    series,
    groups,
    unit_label,
    theme_name,
    digits=0,
    suffix="",
    highlight_key=None,
    annotations=None,
    left=195,
    right=145,
    bar_h=18,
    bar_gap=4,
    group_gap=20,
):
    """
    series: list of (key, label, slot)
    groups: list of (group_label, {series_key: numeric_value})
    annotations: optional dict of (group_idx, series_key) -> extra string
    """
    th = THEMES[theme_name]
    style = "".join(f"--{k}:{v};" for k, v in th.items())
    w = 960
    top = 88
    per_group = len(series) * bar_h + (len(series) - 1) * bar_gap
    plot_h = len(groups) * per_group + max(0, len(groups) - 1) * group_gap
    bottom = 48
    h = top + plot_h + bottom
    plot_w = w - left - right

    vmax = max(
        (vals.get(k) or 0 for _, vals in groups for k, _, _ in series),
        default=1,
    )
    ticks = nice_ticks(vmax * 1.05, 5)
    tmax = ticks[-1] if ticks else 1

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" '
        f'role="img" aria-label="{esc(title)}" font-family=\'{FONT}\' style="{style}">',
        f'<rect width="{w}" height="{h}" fill="var(--surface)"/>',
        f'<text x="24" y="30" font-size="16" font-weight="600" fill="var(--ink)">{esc(title)}</text>',
        f'<text x="24" y="50" font-size="12" fill="var(--ink2)">{esc(subtitle)}</text>',
    ]

    # Legend
    cx = 24
    for _, label, slot in series:
        parts.append(f'<rect x="{cx}" y="62" width="10" height="10" rx="2" fill="var(--{slot})"/>')
        parts.append(f'<text x="{cx + 15}" y="71" font-size="12" fill="var(--ink2)">{esc(label)}</text>')
        cx += 15 + int(6.8 * len(label)) + 20

    # Grid & X ticks
    for tv in ticks:
        x = left + (tv / tmax) * plot_w
        parts.append(
            f'<line x1="{x:.1f}" y1="{top - 6}" x2="{x:.1f}" y2="{top + plot_h}" stroke="var(--grid)" stroke-width="1"/>'
        )
        parts.append(
            f'<text x="{x:.1f}" y="{top + plot_h + 18}" font-size="11" fill="var(--muted)" text-anchor="middle">'
            f"{esc(tick_label(tv, ticks))}</text>"
        )
    parts.append(
        f'<line x1="{left}" y1="{top - 6}" x2="{left}" y2="{top + plot_h}" stroke="var(--axis)" stroke-width="1"/>'
    )
    parts.append(
        f'<text x="{left + plot_w / 2:.1f}" y="{h - 10}" font-size="11" fill="var(--muted)" text-anchor="middle">'
        f"{esc(unit_label)}</text>"
    )

    # Groups & bars
    y = top
    for gidx, (glabel, vals) in enumerate(groups):
        mid_y = y + per_group / 2 + 4
        parts.append(
            f'<text x="{left - 14}" y="{mid_y:.1f}" font-size="12" font-weight="500" fill="var(--ink)" text-anchor="end">'
            f"{esc(glabel)}</text>"
        )
        for idx, (skey, slabel, slot) in enumerate(series):
            v = vals.get(skey, 0) or 0
            by = y + idx * (bar_h + bar_gap)
            bw = (v / tmax) * plot_w if tmax > 0 else 0
            if bw > 0:
                d = rounded_bar_path(left, by, bw, bar_h)
                parts.append(
                    f'<path d="{d}" fill="var(--{slot})"><title>{esc(slabel)}: {esc(fmt_val(v, digits, suffix))}</title></path>'
                )
            val_x = left + bw + 7
            is_hi = skey == highlight_key
            weight = "600" if is_hi else "normal"
            fill = "var(--ink)" if is_hi else "var(--ink2)"
            extra = annotations.get((gidx, skey), "") if annotations else ""
            label_txt = fmt_val(v, digits, suffix) + (f" {extra}" if extra else "")
            parts.append(
                f'<text x="{val_x:.1f}" y="{by + bar_h - 4.5:.1f}" font-size="11.5" font-weight="{weight}" fill="{fill}">'
                f"{esc(label_txt)}</text>"
            )
        y += per_group + group_gap

    parts.append("</svg>\n")
    return "".join(parts), w, h


def render_dual_panel_bars_h(
    title,
    subtitle,
    series,
    panels,
    theme_name,
    highlight_key=None,
    left=172,
    bar_h=15,
    bar_gap=4,
    group_gap=20,
):
    """
    Two side-by-side horizontal grouped bar panels sharing row labels and legend.
    panels: list of 2 dicts:
      {
        "heading": str,
        "unit": str,
        "groups": list of (group_label, {series_key: numeric_value}),
        "digits": int,
        "suffix": str,
      }
    """
    th = THEMES[theme_name]
    style = "".join(f"--{k}:{v};" for k, v in th.items())
    w = 960
    top = 108
    n_groups = len(panels[0]["groups"])
    per_group = len(series) * bar_h + (len(series) - 1) * bar_gap
    plot_h = n_groups * per_group + max(0, n_groups - 1) * group_gap
    bottom = 48
    h = top + plot_h + bottom

    right_pad = 78
    mid_gap = 92
    avail_w = w - left - right_pad - mid_gap
    panel_w = avail_w / 2.0
    panel_xs = [left, left + panel_w + mid_gap]

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" '
        f'role="img" aria-label="{esc(title)}" font-family=\'{FONT}\' style="{style}">',
        f'<rect width="{w}" height="{h}" fill="var(--surface)"/>',
        f'<text x="24" y="30" font-size="16" font-weight="600" fill="var(--ink)">{esc(title)}</text>',
        f'<text x="24" y="50" font-size="12" fill="var(--ink2)">{esc(subtitle)}</text>',
    ]

    # Legend
    cx = 24
    for _, label, slot in series:
        parts.append(f'<rect x="{cx}" y="62" width="10" height="10" rx="2" fill="var(--{slot})"/>')
        parts.append(f'<text x="{cx + 15}" y="71" font-size="12" fill="var(--ink2)">{esc(label)}</text>')
        cx += 15 + int(6.8 * len(label)) + 20

    # Shared row labels on the left
    y = top
    for glabel, _ in panels[0]["groups"]:
        mid_y = y + per_group / 2 + 4
        parts.append(
            f'<text x="{left - 14}" y="{mid_y:.1f}" font-size="12" font-weight="500" fill="var(--ink)" text-anchor="end">'
            f"{esc(glabel)}</text>"
        )
        y += per_group + group_gap

    # Render each panel
    for pidx, panel in enumerate(panels):
        px = panel_xs[pidx]
        groups = panel["groups"]
        digits = panel["digits"]
        suffix = panel["suffix"]

        vmax = max(
            (vals.get(k) or 0 for _, vals in groups for k, _, _ in series),
            default=1,
        )
        ticks = nice_ticks(vmax * 1.08, 4)
        tmax = ticks[-1] if ticks else 1

        # Panel heading
        parts.append(
            f'<text x="{px:.1f}" y="{top - 14}" font-size="12.5" font-weight="600" fill="var(--ink)">'
            f"{esc(panel['heading'])}</text>"
        )

        # Grid & X ticks
        for tv in ticks:
            x = px + (tv / tmax) * panel_w
            parts.append(
                f'<line x1="{x:.1f}" y1="{top - 6}" x2="{x:.1f}" y2="{top + plot_h}" stroke="var(--grid)" stroke-width="1"/>'
            )
            parts.append(
                f'<text x="{x:.1f}" y="{top + plot_h + 18}" font-size="11" fill="var(--muted)" text-anchor="middle">'
                f"{esc(tick_label(tv, ticks))}</text>"
            )
        parts.append(
            f'<line x1="{px:.1f}" y1="{top - 6}" x2="{px:.1f}" y2="{top + plot_h}" stroke="var(--axis)" stroke-width="1"/>'
        )
        parts.append(
            f'<text x="{px + panel_w / 2:.1f}" y="{h - 10}" font-size="11" fill="var(--muted)" text-anchor="middle">'
            f"{esc(panel['unit'])}</text>"
        )

        # Bars
        y = top
        for _, vals in groups:
            for idx, (skey, slabel, slot) in enumerate(series):
                v = vals.get(skey, 0) or 0
                by = y + idx * (bar_h + bar_gap)
                bw = (v / tmax) * panel_w if tmax > 0 else 0
                if bw > 0:
                    d = rounded_bar_path(px, by, bw, bar_h)
                    parts.append(
                        f'<path d="{d}" fill="var(--{slot})"><title>{esc(slabel)}: {esc(fmt_val(v, digits, suffix))}</title></path>'
                    )
                val_x = px + bw + 6
                is_hi = skey == highlight_key
                weight = "600" if is_hi else "normal"
                fill = "var(--ink)" if is_hi else "var(--ink2)"
                parts.append(
                    f'<text x="{val_x:.1f}" y="{by + bar_h - 3.5:.1f}" font-size="11" font-weight="{weight}" fill="{fill}">'
                    f"{esc(fmt_val(v, digits, suffix))}</text>"
                )
            y += per_group + group_gap

    parts.append("</svg>\n")
    return "".join(parts), w, h


def detect_rasterizer():
    for tool in ("rsvg-convert", "resvg", "inkscape"):
        if shutil.which(tool):
            return tool
    try:
        import cairosvg  # noqa: F401
        return "cairosvg"
    except ImportError:
        pass
    if shutil.which("convert"):
        return "convert"
    return None


def flatten_svg_vars(svg_text, theme):
    for k, v in theme.items():
        svg_text = svg_text.replace(f"var(--{k})", v)
    return re.sub(r' style="--[^"]*"', "", svg_text, count=1)


def rasterize_svg(svg_path, png_path, w, h, theme, rasterizer):
    flat_text = flatten_svg_vars(svg_path.read_text(), theme)
    tmp = svg_path.with_suffix(".flat.svg")
    tmp.write_text(flat_text)
    try:
        if rasterizer == "rsvg-convert":
            rc = subprocess.run(
                ["rsvg-convert", "-w", str(w * 2), "-h", str(h * 2), "-o", str(png_path), str(tmp)],
                capture_output=True,
            )
            if rc.returncode != 0:
                raise RuntimeError(rc.stderr.decode())
        elif rasterizer == "resvg":
            rc = subprocess.run(
                ["resvg", "--zoom", "2", str(tmp), str(png_path)],
                capture_output=True,
            )
            if rc.returncode != 0:
                raise RuntimeError(rc.stderr.decode())
        elif rasterizer == "inkscape":
            rc = subprocess.run(
                ["inkscape", str(tmp), "--export-type=png", f"--export-filename={png_path}", f"--export-width={w * 2}"],
                capture_output=True,
            )
            if rc.returncode != 0:
                raise RuntimeError(rc.stderr.decode())
        elif rasterizer == "cairosvg":
            import cairosvg
            cairosvg.svg2png(bytestring=flat_text.encode("utf-8"), write_to=str(png_path), scale=2.0)
        elif rasterizer == "convert":
            rc = subprocess.run(
                [
                    "convert",
                    "-density",
                    "192",
                    "-background",
                    theme["surface"],
                    str(tmp),
                    "-resize",
                    f"{w * 2}x{h * 2}",
                    str(png_path),
                ],
                capture_output=True,
            )
            if rc.returncode != 0:
                raise RuntimeError(rc.stderr.decode())
    finally:
        tmp.unlink(missing_ok=True)
    if not png_path.exists() or png_path.stat().st_size == 0:
        raise RuntimeError(f"failed to rasterize {svg_path}")


def main():
    script_dir = pathlib.Path(__file__).resolve().parent
    ap = argparse.ArgumentParser()
    ap.add_argument("results_json", nargs="?", default=str(script_dir / "results.json"))
    ap.add_argument("--baseline", default="/tmp/nodehttp-bench/baseline.json")
    ap.add_argument("--out-dir", default=str(script_dir / "charts"))
    ap.add_argument("--no-png", action="store_true")
    args = ap.parse_args()

    data = json.loads(pathlib.Path(args.results_json).read_text())
    baseline_path = pathlib.Path(args.baseline)
    baseline = json.loads(baseline_path.read_text()) if baseline_path.exists() else None

    out_dir = pathlib.Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    meta = data["meta"]
    cfg = meta["config"]
    pkgs = meta["packages"]
    nh_ver = pkgs["nodehttp"]["version"] if pkgs.get("nodehttp") else "1.9.2"
    date_str = meta.get("date") or meta["timestamp"][:10]
    meta_line = (
        f"Medians of {cfg['rounds']} rotated rounds ({cfg['connections']} conns, "
        f"{cfg['httpReqs']:,} reqs/run) on {meta['nodeVersion']} ({date_str})"
    )

    http_series = [
        ("nodehttp-custom", f"nodehttp {nh_ver}", "s1"),
        ("node-http", "node:http", "s2"),
        ("fastify", f"fastify {pkgs['fastify']['version']}" if pkgs.get("fastify") else "fastify", "s3"),
        ("hono", f"hono {pkgs['hono']['version']}" if pkgs.get("hono") else "hono", "s4"),
        ("express", f"express {pkgs['express']['version']}" if pkgs.get("express") else "express", "s5"),
    ]
    # Filter to targets present in results
    present_http = set(data["http"]["a"]["targets"].keys())
    http_series = [s for s in http_series if s[0] in present_http]

    workloads = [
        ("a", "Plaintext (GET /ping)"),
        ("b", "JSON (GET /json)"),
        ("c", "20 routes (GET /route-19)"),
        ("d", "Static 4 KiB HTML"),
    ]

    rasterizer = None if args.no_png else detect_rasterizer()
    written = []

    def emit(name, render_fn):
        for theme_name in ("light", "dark"):
            svg_text, w, h = render_fn(theme_name)
            stem = name if theme_name == "light" else f"{name}-dark"
            svg_path = out_dir / f"{stem}.svg"
            svg_path.write_text(svg_text)
            written.append(str(svg_path))
            if rasterizer:
                png_path = out_dir / f"{stem}.png"
                rasterize_svg(svg_path, png_path, w, h, THEMES[theme_name], rasterizer)
                written.append(str(png_path))

    # 1. HTTP throughput (req/s)
    rps_groups = [
        (label, {k: data["http"][bid]["targets"][k]["medianReqPerSec"] for k, _, _ in http_series})
        for bid, label in workloads
    ]
    emit(
        "http-rps",
        lambda th: render_grouped_bars_h(
            f"HTTP/1.1 request throughput (nodehttp {nh_ver} vs Node.js rivals)",
            f"Requests per second (higher is better). {meta_line}.",
            http_series,
            rps_groups,
            "Requests / sec (higher is better)",
            th,
            digits=0,
            suffix="",
            highlight_key="nodehttp-custom",
            left=195,
            right=105,
        ),
    )

    # 2. HTTP latency (p50 & p99 in ms)
    p50_groups = [
        (label, {k: data["http"][bid]["targets"][k]["medianP50Ms"] for k, _, _ in http_series})
        for bid, label in workloads
    ]
    p99_groups = [
        (label, {k: data["http"][bid]["targets"][k]["medianP99Ms"] for k, _, _ in http_series})
        for bid, label in workloads
    ]
    emit(
        "http-latency",
        lambda th: render_dual_panel_bars_h(
            f"HTTP/1.1 latency p50 and p99 (nodehttp {nh_ver} vs Node.js rivals)",
            f"Request latency in milliseconds (lower is better). {meta_line}.",
            http_series,
            [
                {
                    "heading": "Median latency (p50)",
                    "unit": "p50 latency in ms (lower is better)",
                    "groups": p50_groups,
                    "digits": 2,
                    "suffix": " ms",
                },
                {
                    "heading": "Tail latency (p99)",
                    "unit": "p99 latency in ms (lower is better)",
                    "groups": p99_groups,
                    "digits": 2,
                    "suffix": " ms",
                },
            ],
            th,
            highlight_key="nodehttp-custom",
            left=178,
            bar_h=15,
            bar_gap=4,
            group_gap=20,
        ),
    )

    # 3. WebSocket 1 KiB echo (msg/s & MiB/s)
    if data.get("ws"):
        ws_targets = data["ws"]["targets"]
        ws_series = [
            ("nodehttp-custom", f"nodehttp {nh_ver} (custom)", "s1"),
            ("nodehttp-native", f"nodehttp {nh_ver} (native)", "s3"),
            ("ws", f"ws {pkgs['ws']['version']}" if pkgs.get("ws") else "ws", "s2"),
        ]
        ws_series = [s for s in ws_series if s[0] in ws_targets]
        ws_meta = (
            f"Medians of {cfg['rounds']} rotated rounds ({cfg['connections']} conns, "
            f"{cfg['wsMsgs']:,} x 1 KiB echo) on {meta['nodeVersion']} ({date_str})"
        )
        emit(
            "ws-echo",
            lambda th: render_dual_panel_bars_h(
                f"WebSocket 1 KiB echo throughput (nodehttp {nh_ver} vs ws)",
                f"Messages/sec and payload MiB/sec (higher is better). {ws_meta}.",
                ws_series,
                [
                    {
                        "heading": "Message rate (msg/s)",
                        "unit": "Messages / sec (higher is better)",
                        "groups": [
                            ("1 KiB echo", {k: ws_targets[k]["medianMsgPerSec"] for k, _, _ in ws_series}),
                        ],
                        "digits": 0,
                        "suffix": "",
                    },
                    {
                        "heading": "Payload throughput (MiB/s)",
                        "unit": "MiB / sec (higher is better)",
                        "groups": [
                            ("1 KiB echo", {k: ws_targets[k]["medianMibPerSec"] for k, _, _ in ws_series}),
                        ],
                        "digits": 1,
                        "suffix": " MiB/s",
                    },
                ],
                th,
                highlight_key="nodehttp-custom",
                left=120,
                bar_h=24,
                bar_gap=10,
                group_gap=20,
            ),
        )

    # 4. Evolution: nodehttp 1.9.1 baseline vs 1.9.2 turbo across all 5 workloads
    if baseline:
        evo_series = [
            ("v192", f"nodehttp {nh_ver} (turbo)", "s1"),
            ("v191", "nodehttp 1.9.1 (baseline)", "s2"),
        ]
        evo_groups = []
        evo_ann = {}
        evo_rows = [
            ("Plaintext (GET /ping)", baseline["http"]["a"]["targets"]["nodehttp-custom"]["medianReqPerSec"], data["http"]["a"]["targets"]["nodehttp-custom"]["medianReqPerSec"]),
            ("JSON (GET /json)", baseline["http"]["b"]["targets"]["nodehttp-custom"]["medianReqPerSec"], data["http"]["b"]["targets"]["nodehttp-custom"]["medianReqPerSec"]),
            ("20 routes (GET /route-19)", baseline["http"]["c"]["targets"]["nodehttp-custom"]["medianReqPerSec"], data["http"]["c"]["targets"]["nodehttp-custom"]["medianReqPerSec"]),
            ("Static 4 KiB HTML", baseline["http"]["d"]["targets"]["nodehttp-custom"]["medianReqPerSec"], data["http"]["d"]["targets"]["nodehttp-custom"]["medianReqPerSec"]),
        ]
        if baseline.get("ws") and data.get("ws"):
            evo_rows.append(
                (
                    "WebSocket 1 KiB echo",
                    baseline["ws"]["targets"]["nodehttp-custom"]["medianMsgPerSec"],
                    data["ws"]["targets"]["nodehttp-custom"]["medianMsgPerSec"],
                )
            )
        for idx, (label, v_old, v_new) in enumerate(evo_rows):
            evo_groups.append((label, {"v192": v_new, "v191": v_old}))
            if v_old > 0:
                ratio = v_new / v_old
                pct = ((v_new - v_old) / v_old) * 100.0
                sign = "+" if pct >= 0 else ""
                evo_ann[(idx, "v192")] = f"({ratio:.2f}x, {sign}{pct:.0f}%)"

        emit(
            "evolution",
            lambda th: render_grouped_bars_h(
                f"nodehttp evolution: 1.9.1 baseline vs {nh_ver} turbo",
                f"Throughput in req/s (HTTP) and msg/s (WebSocket), higher is better. {meta['nodeVersion']} ({date_str}).",
                evo_series,
                evo_groups,
                "Throughput: req/s (HTTP) or msg/s (WebSocket), higher is better",
                th,
                digits=0,
                suffix="",
                highlight_key="v192",
                annotations=evo_ann,
                left=195,
                right=175,
                bar_h=20,
                bar_gap=5,
                group_gap=20,
            ),
        )

    print(f"rasterizer={rasterizer or 'none'} generated={len(written)}")
    for p in written:
        print(f"  {p}")


if __name__ == "__main__":
    main()
