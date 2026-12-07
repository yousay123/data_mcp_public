"""Trusted adapter to ordinary matplotlib; no model code or custom business types."""
import base64
import io
import math
from decimal import Decimal


def build_figure(binding):
    import matplotlib
    matplotlib.use('Agg')
    from matplotlib import pyplot as plt
    plt.rcParams['text.usetex'] = False
    plt.rcParams['text.parse_math'] = False
    plt.rcParams['axes.unicode_minus'] = False
    # Use available ordinary fonts, without reading model-specified font paths.
    plt.rcParams['font.family'] = ['DejaVu Sans', 'Arial Unicode MS', 'Noto Sans CJK SC', 'sans-serif']
    rows, x = binding['rows'], binding['x']
    figure, main = plt.subplots(figsize=(10, 5), layout='constrained')
    positions = list(range(len(rows)))
    axes = {}
    colors = plt.rcParams["axes.prop_cycle"].by_key()["color"]
    line_axes = set()
    lines, names = [], []
    bars = [s for s in binding['series'] if s['kind'] == 'bar']
    bar_index = 0
    for series_index, s in enumerate(binding['series']):
        col = s['column']; unit = binding['units'][col]
        # Unknown source units are kept apart, even when numeric values happen
        # to have similar magnitudes. Counts and ratios never share by accident.
        key = unit or col
        if key not in axes:
            ax = main if not axes else main.twinx()
            if axes: ax.spines['right'].set_position(('outward', 60 * (len(axes)-1)))
            axes[key] = ax
            ax.set_ylabel(binding['labels'][col] + '（单位未确认）' if unit.startswith('原字段单位：') or not unit else unit)
        ax = axes[key]
        values = [math.nan if r[col] is None else float(Decimal(str(r[col]))) for r in rows]
        label = binding['labels'][col]
        color = colors[series_index % len(colors)]
        if s['kind'] == 'line':
            plotted, = ax.plot(positions, values, marker='o', label=label, color=color, zorder=5)
            line_axes.add(ax)
        else:
            width = .8 / len(bars)
            plotted = ax.bar([p - .4 + width*(bar_index+.5) for p in positions], values, width=width, label=label, color=color, zorder=1)
            bar_index += 1
        lines.append(plotted); names.append(label)
        ax.ticklabel_format(axis='y', style='plain', useOffset=False)
    for ax in axes.values():
        ax.set_zorder(2 if ax in line_axes else 1)
        ax.patch.set_visible(False)
    main.set_xticks(positions, [str(r[x]) if r[x] is not None else '(null)' for r in rows], rotation=35, ha='right')
    main.set_xlabel(binding['labels'][x])
    from textwrap import fill
    if binding['scope']: figure.suptitle(fill(binding['scope'], width=70))
    main.legend(lines, names, loc='best')
    return figure, list(axes.values())


def render(binding):
    from matplotlib import pyplot as plt
    figure = None
    try:
        figure, _ = build_figure(binding)
        stream = io.BytesIO()
        figure.savefig(stream, format='png', dpi=130)
        data = stream.getvalue()
        if len(data) > 8*1024*1024:
            raise ValueError('chart_capacity')
        return base64.b64encode(data).decode('ascii')
    finally:
        if figure is not None: plt.close(figure)
