"""Vibration trend classification and onset estimation.

Reads one JSON line per .in file (keys: timestamps, values) and writes one
JSON line {"label": ..., "onset_time": ...} per .out file.

Method (all in log space, where level shifts are multiplicative):
  1. Drop low floor readings logged during inactive stretches (a reading is
     floor when it is far below its time-neighbours, or when it belongs to a
     tight low cluster well below the rest of the series).
  2. Drop isolated sensor glitches (a single reading far from a short
     rolling median while both neighbours sit near it).
  3. Apply the insufficient-data rules A (fewer than 15 active readings)
     and B (active span under 14 days).
  4. Fit change-point models with prefix sums (O(n) scan): a step (two
     levels), a sustained rise (level, then a linear trend), and a spike
     (level, bump, recovery).  Pick by BIC, then apply magnitude gates so
     negligible drift is not mistaken for a change.
  5. If no confirmed change fits, apply rule C (a short elevated tail at
     the very end) and otherwise answer no_change.
"""

import json
import math
import os
import sys

LABELS = ("sustained_rise", "step_stable", "spike_recovery",
          "no_change", "insufficient_data")


def median(xs):
    s = sorted(xs)
    n = len(s)
    if n == 0:
        return 0.0
    m = n // 2
    if n % 2:
        return s[m]
    return 0.5 * (s[m - 1] + s[m])


def mean(xs):
    return sum(xs) / len(xs) if xs else 0.0


def log_or_none(v):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    if x <= 0.0 or not math.isfinite(x):
        return None
    return math.log(x)


def active_mask(t, v):
    """True for readings taken while the machine is active.

    Floor readings are far below the active baseline.  Two detectors:
    a local one (a reading far below its time-neighbours catches floors
    interleaved with active readings) and a global one (a tight cluster
    near the series minimum, well below the rest, catches long inactive
    stretches where every neighbour is also floor).
    """
    n = len(v)
    logs = [math.log(x) for x in v]
    keep = [True] * n
    # Local detector: compare with the median of nearby readings.
    for i in range(n):
        lo = max(0, i - 3)
        hi = min(n, i + 4)
        neigh = [logs[j] for j in range(lo, hi) if j != i]
        if neigh and logs[i] < median(neigh) - math.log(2.5):
            keep[i] = False
    # Global detector: tight low cluster near the minimum.
    vmin = min(v)
    cluster = [x for x in v if x < 2.0 * vmin]
    if 0 < len(cluster) < 0.6 * n:
        rest = [x for x in v if x >= 2.0 * vmin]
        if rest and median(rest) > 3.0 * median(cluster):
            for i in range(n):
                if v[i] < 2.0 * vmin:
                    keep[i] = False
    return keep


def deglitch(t, y):
    """Drop isolated spikes/dips from the active log series.

    A reading is a glitch when it sits far from the rolling median of its
    neighbours while both adjacent readings sit near that median, so a
    genuine step (where following readings stay high) is never removed.
    """
    n = len(y)
    if n < 3:
        return list(range(n))
    keep = []
    for i in range(n):
        lo = max(0, i - 2)
        hi = min(n, i + 3)
        neigh = [y[j] for j in range(lo, hi) if j != i]
        med = median(neigh)
        dev = abs(y[i] - med)
        if dev <= math.log(2.5):
            keep.append(i)
            continue
        prev_ok = (i == 0) or abs(y[i - 1] - med) < math.log(1.4)
        next_ok = (i == n - 1) or abs(y[i + 1] - med) < math.log(1.4)
        if prev_ok and next_ok:
            continue  # isolated glitch
        keep.append(i)
    return keep


def noise_sigma(y):
    """Robust noise scale from successive differences of log values."""
    if len(y) < 4:
        return 0.05
    diffs = [y[i + 1] - y[i] for i in range(len(y) - 1)]
    centre = median(diffs)
    mad = median([abs(d - centre) for d in diffs])
    sig = 1.4826 * mad / math.sqrt(2.0)
    return min(0.5, max(0.02, sig))


# ---------------------------------------------------------------------------
# Change-point fitting on the active, de-glitched log series.
# Prefix sums make every segment fit O(1), so the full scan is O(n).
# ---------------------------------------------------------------------------

class Prefix:
    def __init__(self, t, y):
        n = len(t)
        self.n = n
        self.t = t
        self.sy = [0.0] * (n + 1)
        self.syy = [0.0] * (n + 1)
        self.st = [0.0] * (n + 1)
        self.stt = [0.0] * (n + 1)
        self.sty = [0.0] * (n + 1)
        for i in range(n):
            self.sy[i + 1] = self.sy[i] + y[i]
            self.syy[i + 1] = self.syy[i] + y[i] * y[i]
            self.st[i + 1] = self.st[i] + t[i]
            self.stt[i + 1] = self.stt[i] + t[i] * t[i]
            self.sty[i + 1] = self.sty[i] + t[i] * y[i]

    def _seg(self, a, b):
        """(count, sum y, sum y^2, sum t, sum t^2, sum t*y) for [a, b)."""
        return (b - a, self.sy[b] - self.sy[a], self.syy[b] - self.syy[a],
                self.st[b] - self.st[a], self.stt[b] - self.stt[a],
                self.sty[b] - self.sty[a])

    def mean_sse(self, a, b):
        n, sy, syy, _, _, _ = self._seg(a, b)
        if n <= 0:
            return 0.0, 0.0
        mu = sy / n
        sse = syy - sy * sy / n
        return mu, max(sse, 0.0)

    def lin_sse(self, a, b):
        """Least-squares line fit; returns (sse, slope, intercept)."""
        n, sy, syy, st, stt, sty = self._seg(a, b)
        if n < 2:
            return self.mean_sse(a, b)[1], 0.0, (sy / n if n else 0.0)
        sxx = stt - st * st / n
        if sxx <= 1e-12:
            return self.mean_sse(a, b)[1], 0.0, sy / n
        sxy = sty - st * sy / n
        slope = sxy / sxx
        inter = (sy - slope * st) / n
        sse = syy - 2.0 * slope * sty - 2.0 * inter * sy \
            + slope * slope * stt + 2.0 * slope * inter * st \
            + inter * inter * n
        return max(sse, 0.0), slope, inter


def bic(sse, n, p):
    if n <= 0 or sse <= 0.0:
        return float("inf")
    return n * math.log(sse / n) + p * math.log(n)


def confirmed(k, m, t):
    """A change at index k (post group k..m) meets the confirmation rules:
    at least 6 readings strictly before, spanning >= 10 days, and at
    least 7 at/after onset spanning >= 14 days."""
    if k < 6 or m - k < 7:
        return False
    if t[k - 1] - t[0] < 10.0:
        return False
    if t[m - 1] - t[k] < 14.0:
        return False
    return True


def best_step(px):
    """Best two-level split; returns (sse, k) or None."""
    n, t = px.n, px.t
    best = None
    for k in range(6, n - 6):
        if not confirmed(k, n, t):
            continue
        sse = px.mean_sse(0, k)[1] + px.mean_sse(k, n)[1]
        if best is None or sse < best[0]:
            best = (sse, k)
    return best


def best_rise(px):
    """Best two-line split (a slope change); returns (sse, k, pre, post).

    Fitting a line on both sides pins the break where the slope actually
    changes, instead of letting a slow pre-onset drift pull the break
    early.  pre/post are (slope, intercept) of the two fitted lines.
    """
    n, t = px.n, px.t
    best = None
    for k in range(6, n - 6):
        if not confirmed(k, n, t):
            continue
        sse_pre, slope_pre, inter_pre = px.lin_sse(0, k)
        sse_post, slope_post, inter_post = px.lin_sse(k, n)
        sse = sse_pre + sse_post
        if best is None or sse < best[0]:
            best = (sse, k, (slope_pre, inter_pre),
                    (slope_post, inter_post))
    return best


def best_spike(px):
    """Best level-bump-recovery triple; returns (sse, k, m) or None.

    Two-stage search: take the best single split, then split the side
    that still contains a level change, in both orders.
    """
    n, t = px.n, px.t
    step = best_step(px)
    if step is None:
        return None
    _, k1 = step
    cands = []
    # Split the post part: bump = [k1, m), recovery = [m, n).
    for m in range(k1 + 4, n - 2):
        if t[m - 1] - t[k1] < 2.0:
            continue
        if n - m < 3:
            continue
        sse = (px.mean_sse(0, k1)[1] + px.mean_sse(k1, m)[1]
               + px.mean_sse(m, n)[1])
        cands.append((sse, k1, m))
    # Split the pre part: bump = [k, k1), recovery = [k1, n).
    for k in range(6, k1 - 3):
        if t[k1 - 1] - t[k] < 2.0:
            continue
        sse = (px.mean_sse(0, k)[1] + px.mean_sse(k, k1)[1]
               + px.mean_sse(k1, n)[1])
        cands.append((sse, k, k1))
    if not cands:
        return None
    return min(cands)


def _three_seg_best(px, k1_list, k2_list_fn):
    """Best three-segment piecewise-linear fit over the given candidate
    break lists; returns (sse, k1, k2) or None."""
    n, t = px.n, px.t
    best = None
    for k1 in k1_list:
        if k1 < 6 or k1 > n - 13:
            continue
        if t[k1 - 1] - t[0] < 10.0:
            continue
        for k2 in k2_list_fn(k1):
            if k2 < k1 + 6 or k2 > n - 7:
                continue
            if t[k2 - 1] - t[k1] < 2.0 or t[-1] - t[k2] < 2.0:
                continue
            sse = (px.lin_sse(0, k1)[0] + px.lin_sse(k1, k2)[0]
                   + px.lin_sse(k2, n)[0])
            if best is None or sse < best[0]:
                best = (sse, k1, k2)
    return best


def refine_rise_onset(px, k_star):
    """Refine a rise onset with a three-segment piecewise-linear fit.

    A rise may slow down (or speed up) after onset, which pulls a single
    two-line break away from the true onset.  The first break of the
    three-segment fit is the onset.  A coarse grid plus one local
    refinement keeps the scan fast even for very long series.  The
    refined break is adopted only when it clearly beats the two-line
    fit, so a straight-line rise keeps its original break.
    """
    n, t = px.n, px.t
    if n < 25:
        return k_star
    sse_two = px.lin_sse(0, k_star)[0] + px.lin_sse(k_star, n)[0]
    step1 = max(1, (n - 18) // 120)
    step2 = max(1, n // 60)
    k1s = list(range(6, n - 12, step1))
    best = _three_seg_best(
        px, k1s, lambda k1: range(k1 + 6, n - 6, step2))
    if best is None:
        return k_star
    _, bk1, bk2 = best
    fine1 = list(range(max(6, bk1 - step1), min(n - 12, bk1 + step1 + 1),
                       max(1, step1 // 8)))
    best2 = _three_seg_best(
        px, fine1,
        lambda k1: range(max(k1 + 6, bk2 - step2),
                         min(n - 6, bk2 + step2 + 1),
                         max(1, step2 // 8)))
    if best2 is not None and best2[0] < best[0]:
        best = best2
    if best[0] < 0.9 * sse_two:
        return best[1]
    return k_star


def validate_choice(t, y, label, k, m, sigma, gate):
    """Check a chosen change is not an artefact of the last few readings.

    A short elevated tail (rule C territory) can masquerade as a confirmed
    change by pulling the fitted onset a few weeks before the end.  Refit
    the same model with the last 5 readings dropped: a genuine change
    survives, a tail-only one vanishes.
    """
    n = len(y)
    n2 = n - 5
    if n2 < 20:
        return True
    if k >= n2:
        return False
    px2 = Prefix(t[:n2], y[:n2])
    _, sse0 = px2.mean_sse(0, n2)
    bic0 = bic(sse0, n2, 2)
    if label == "step_stable":
        mu_pre, _ = px2.mean_sse(0, k)
        mu_post, _ = px2.mean_sse(k, n2)
        if mu_post <= mu_pre or abs(mu_post - mu_pre) < gate:
            return False
        sse = px2.mean_sse(0, k)[1] + px2.mean_sse(k, n2)[1]
        return bic(sse, n2, 3) < bic0 - 10.0
    if label == "sustained_rise":
        _, slope_pre, inter_pre = px2.lin_sse(0, k)
        _, slope_post, inter_post = px2.lin_sse(k, n2)
        if slope_post <= 0.0 or slope_post <= 2.0 * slope_pre:
            return False
        start = inter_post + slope_post * t[k]
        end = inter_post + slope_post * t[n2 - 1]
        pre_at_k = inter_pre + slope_pre * t[k]
        return (end - start >= max(0.25, 4.0 * sigma)
                and end - pre_at_k >= 0.12)
    if label == "spike_recovery":
        if m is None or m >= n2 or n2 - m < 3:
            return False
        mu_a, _ = px2.mean_sse(0, k)
        mu_b, _ = px2.mean_sse(k, m)
        mu_c, _ = px2.mean_sse(m, n2)
        if mu_b - max(mu_a, mu_c) < gate:
            return False
        return abs(mu_c - mu_a) < 0.5 * (mu_b - mu_a)
    return True


def rule_c_tail(t, y, sigma):
    """Rule C: a clear upward departure only at the very end, with just
    2-5 elevated active readings, and under 7 days from the midpoint
    between the last pre-departure reading and the first elevated tail
    reading to the last active reading.  A decaying restart transient,
    a return to an earlier high regime, or a lone glitch does not count.
    """
    n = len(y)
    if n < 20:
        return False
    base = median(y[:-5]) if n > 10 else median(y)
    for tail_len in (2, 3, 4, 5):
        tail = y[n - tail_len:]
        pre = y[:n - tail_len]
        if len(pre) < 10:
            continue
        pre_med = median(pre[-12:])
        lift = mean(tail) - pre_med
        if lift < max(0.25, 4.0 * sigma):
            continue
        if min(tail) < pre_med + 0.5 * lift:
            continue  # not all tail readings clearly elevated
        if tail[-1] < pre_med + 0.15:
            continue  # decayed back: a restart transient
        # Return to an earlier high regime?
        tail_mean = mean(tail)
        earlier_high = False
        for s in range(0, max(1, n - tail_len - 4)):
            win = y[s:s + 5]
            if len(win) >= 4 and abs(mean(win) - tail_mean) < 0.2:
                earlier_high = True
                break
        if earlier_high:
            continue
        mid = 0.5 * (t[n - tail_len - 1] + t[n - tail_len])
        if t[-1] - mid < 7.0:
            return True
    return False


def classify(t_all, v_all):
    n_all = len(t_all)
    if n_all < 4:
        return "insufficient_data", None
    keep = active_mask(t_all, v_all)
    ta = [t_all[i] for i in range(n_all) if keep[i]]
    va = [v_all[i] for i in range(n_all) if keep[i]]
    # Rule A: fewer than 15 active readings (glitches still count).
    if len(ta) < 15:
        return "insufficient_data", None
    # Rule B: active span under 14 days.
    if ta[-1] - ta[0] < 14.0:
        return "insufficient_data", None

    ya = [math.log(x) for x in va]
    idx = deglitch(ta, ya)
    t = [ta[i] for i in idx]
    y = [ya[i] for i in idx]
    n = len(y)
    if n < 15 or t[-1] - t[0] < 14.0:
        return "insufficient_data", None

    sigma = noise_sigma(y)
    px = Prefix(t, y)
    _, sse0 = px.mean_sse(0, n)
    bic0 = bic(sse0, n, 2)
    gate = max(0.12, 3.0 * sigma)

    step = best_step(px)
    rise = best_rise(px)
    spike = best_spike(px)

    choice = None  # (bic, label, onset_index, recovery_index)
    if step is not None:
        sse_s, k = step
        mu_pre, _ = px.mean_sse(0, k)
        mu_post, _ = px.mean_sse(k, n)
        if abs(mu_post - mu_pre) >= gate and mu_post > mu_pre:
            b = bic(sse_s, n, 3)
            if b < bic0 - 10.0:
                choice = (b, "step_stable", k, None)
    if rise is not None:
        sse_r, k, (slope_pre, inter_pre), (slope_post, inter_post) = rise
        if slope_post > 0.0 and slope_post > 2.0 * slope_pre:
            start = inter_post + slope_post * t[k]
            end = inter_post + slope_post * t[-1]
            pre_at_k = inter_pre + slope_pre * t[k]
            if end - start >= max(0.25, 4.0 * sigma) and end - pre_at_k >= 0.12:
                b = bic(sse_r, n, 5)
                if b < bic0 - 10.0 and (choice is None or b < choice[0]):
                    choice = (b, "sustained_rise", k, None)
    if spike is not None:
        sse_p, k, m = spike
        mu_a, _ = px.mean_sse(0, k)
        mu_b, _ = px.mean_sse(k, m)
        mu_c, _ = px.mean_sse(m, n)
        elev = mu_b - max(mu_a, mu_c)
        if (elev >= gate and mu_b > mu_a and m - k >= 4
                and t[m - 1] - t[k] >= 2.0 and n - m >= 3
                and abs(mu_c - mu_a) < 0.5 * (mu_b - mu_a)):
            b = bic(sse_p, n, 5)
            if b < bic0 - 10.0 and (choice is None or b < choice[0]):
                choice = (b, "spike_recovery", k, m)

    if choice is not None:
        _, label, k, m = choice
        if not validate_choice(t, y, label, k, m, sigma, gate):
            choice = None

    if choice is not None:
        _, label, k, m = choice
        if label == "sustained_rise":
            k = refine_rise_onset(px, k)
        onset = 0.5 * (t[k - 1] + t[k]) if 0 < k < n else t[k]
        onset = min(max(onset, t_all[0]), t_all[-1])
        return label, onset

    if rule_c_tail(t, y, sigma):
        return "insufficient_data", None
    return "no_change", None


def process_file(in_path, out_path):
    with open(in_path, "r", encoding="utf-8") as fh:
        data = json.loads(fh.read().strip().splitlines()[0])
    t = [float(x) for x in data["timestamps"]]
    v = [float(x) for x in data["values"]]
    label, onset = classify(t, v)
    with open(out_path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"label": label, "onset_time": onset}) + "\n")


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    in_dir = os.environ.get("MAKEFUN_INPUT_DIR", "/input")
    out_dir = os.environ.get("MAKEFUN_OUTPUT_DIR", "/output")
    if len(argv) >= 2:
        in_dir, out_dir = argv[0], argv[1]
    os.makedirs(out_dir, exist_ok=True)
    for name in sorted(os.listdir(in_dir)):
        if not name.endswith(".in"):
            continue
        stem = name[:-3]
        process_file(os.path.join(in_dir, name),
                     os.path.join(out_dir, stem + ".out"))


if __name__ == "__main__":
    main()
