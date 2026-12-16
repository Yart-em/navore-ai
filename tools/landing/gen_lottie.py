"""Generate the four Navore 'about' Lottie animations (bodymovin 5.7 schema).

Palette = landing tokens: gild-b (255,240,204), gild-a (174,147,87),
copper (204,145,102), silver (199,201,209), slate (46,48,56).
Every animation loops seamlessly: anything still in flight at the loop seam
is duplicated on a layer shifted by -PERIOD (layer `st`), so the seam is
invisible.
"""
import json, math, random, os, sys

OUT = sys.argv[1] if len(sys.argv) > 1 else "."
FR = 30

GOLD_B = [1.0, 0.941, 0.8]
GOLD_A = [0.682, 0.576, 0.341]
COPPER = [0.8, 0.569, 0.4]
SILVER = [0.78, 0.788, 0.82]
SLATE = [0.243, 0.255, 0.29]

EASE_OUT = ({"x": [0.23], "y": [1]}, {"x": [0.32], "y": [1]})
EASE_IO = ({"x": [0.65], "y": [0]}, {"x": [0.35], "y": [1]})
EASE_IN = ({"x": [0.5], "y": [0]}, {"x": [0.75], "y": [0.6]})
LINEAR = ({"x": [0], "y": [0]}, {"x": [1], "y": [1]})


def st(x):
    return {"a": 0, "k": x}


def anim(frames, ease=EASE_IO):
    """frames: [(t, value), ...]; value scalar or list."""
    ks = []
    for i, (t, val) in enumerate(frames):
        k = {"t": t, "s": val if isinstance(val, list) else [val]}
        if i < len(frames) - 1:
            o, ii = ease
            k["o"], k["i"] = o, ii
        ks.append(k)
    return {"a": 1, "k": ks}


def prop(x):
    return x if isinstance(x, dict) and "a" in x else st(x)


def path(verts, ins=None, outs=None, closed=False):
    n = len(verts)
    ins = ins or [[0, 0]] * n
    outs = outs or [[0, 0]] * n
    return {"ty": "sh", "ks": st({"i": ins, "o": outs, "v": verts, "c": closed})}


def stroke(rgb, w, op=100):
    return {"ty": "st", "c": st(rgb + [1]), "o": prop(op), "w": prop(w),
            "lc": 2, "lj": 2, "ml": 4, "bm": 0}


def fill(rgb, op=100):
    return {"ty": "fl", "c": st(rgb + [1]), "o": prop(op), "r": 1, "bm": 0}


def trim(s, e, o=0):
    return {"ty": "tm", "s": prop(s), "e": prop(e), "o": prop(o), "m": 1}


def ellipse(p, size):
    return {"ty": "el", "p": prop(p), "s": prop(size), "d": 1}


def rect(p, size, r):
    return {"ty": "rc", "p": prop(p), "s": prop(size), "r": prop(r), "d": 1}


def tr(p=(0, 0), a=(0, 0), s=(100, 100), r=0, o=100):
    return {"ty": "tr", "p": prop(list(p) if not isinstance(p, dict) else p),
            "a": prop(list(a)), "s": prop(list(s) if not isinstance(s, dict) else s),
            "r": prop(r), "o": prop(o), "sk": st(0), "sa": st(0)}


def group(items, name="g", **t):
    return {"ty": "gr", "nm": name, "it": items + [tr(**t)]}


def layer(ind, name, shapes, op, o=100, p=(0, 0), s=(100, 100), st_=0, a=(0, 0)):
    ks = {"o": prop(o), "r": st(0),
          "p": prop(list(p) + [0] if not isinstance(p, dict) else p),
          "a": st(list(a) + [0]),
          "s": prop(list(s) + [100] if not isinstance(s, dict) else s)}
    return {"ddd": 0, "ind": ind, "ty": 4, "nm": name, "sr": 1, "ks": ks, "ao": 0,
            "shapes": shapes, "ip": 0, "op": op, "st": st_, "bm": 0}


def comp(name, w, h, op, layers):
    for i, l in enumerate(layers):
        l["ind"] = i + 1
    return {"v": "5.7.4", "fr": FR, "ip": 0, "op": op, "w": w, "h": h,
            "nm": name, "ddd": 0, "assets": [], "layers": layers}


def spark_trim(t0, travel, lag, ease=EASE_IO):
    """A short bright segment travelling along a path from 0 to 100 %."""
    return trim(anim([(t0 + lag, 0), (t0 + travel + lag, 100)], ease),
                anim([(t0, 0), (t0 + travel, 100)], ease))


def with_wrap(make_layer, period):
    """Return the layer and a copy shifted one period earlier (seamless loop)."""
    a = make_layer(0)
    b = make_layer(-period)
    return [a, b]


def bez(p0, c1, c2, p3, t):
    u = 1 - t
    return [u**3 * p0[i] + 3 * u * u * t * c1[i] + 3 * u * t * t * c2[i] + t**3 * p3[i] for i in (0, 1)]


def star_path(R, pinch=0.18):
    """Four-point concave star, like the Navore mark."""
    # Each side runs tip -> next tip with both control points pulled to
    # `pinch` of the way out from the centre, so the sides bow inward.
    tips = [(0, -R), (R, 0), (0, R), (-R, 0)]
    verts = [[x, y] for x, y in tips]
    tang = [[x * (pinch - 1), y * (pinch - 1)] for x, y in tips]
    return path(verts, tang, tang, True)


# ---------------------------------------------------------------------------
# 1. signal: thousands of emails converge into one ranked line
# ---------------------------------------------------------------------------
def build_signal():
    W, H, P = 960, 540, 180
    F = [500, 270]
    rnd = random.Random(7)
    strands = []
    for j in range(38):
        y0 = 20 + j * (500 / 37) + rnd.uniform(-10, 10)
        x0 = rnd.uniform(-30, 20)
        if j % 6 == 0:  # a few enter from the top and bottom edges
            x0 = rnd.uniform(40, 220)
            y0 = -10 if j % 12 == 0 else H + 10
        c1 = [x0 + rnd.uniform(160, 380), rnd.uniform(0, H)]
        c2 = [F[0] - rnd.uniform(90, 210), F[1] + rnd.uniform(-26, 26)]
        strands.append(([x0, y0], c1, c2))

    def strand_shape(p0, c1, c2):
        return path([p0, F], ins=[[0, 0], [c2[0] - F[0], c2[1] - F[1]]],
                    outs=[[c1[0] - p0[0], c1[1] - p0[1]], [0, 0]])

    layers = []
    # outgoing line (the ranked short list)
    E1, E1c1, E1c2 = [W + 10, 226], [F[0] + 170, F[1]], [W - 170, 232]
    out_main = path([F, E1], ins=[[0, 0], [E1c2[0] - E1[0], E1c2[1] - E1[1]]],
                    outs=[[E1c1[0] - F[0], E1c1[1] - F[1]], [0, 0]])
    out_low = path([F, [W + 10, 270]])

    # sparks on the outgoing line
    for i, t0 in enumerate([20, 80, 140]):
        def mk(shift, t0=t0):
            return layer(0, f"out-spark-{i}", [group([out_main, spark_trim(t0, 46, 14, EASE_IN),
                                                       stroke(GOLD_B, 2.2, 100)])], P, st_=shift)
        layers += with_wrap(mk, P)
    # beads on the outgoing line
    for t in (0.34, 0.62):
        x, y = bez(F, E1c1, E1c2, E1, t)
        layers.append(layer(0, "bead", [group([ellipse([x, y], [7, 7]), fill(COPPER, 100)])], P))

    # focal point: core + pulsing halo (3 pulses per loop)
    layers.append(layer(0, "core", [group([ellipse(F, [9, 9]), fill(GOLD_B, 100)])], P))
    halo_s = anim([(0, [70, 70]), (30, [130, 130]), (60, [70, 70]), (90, [130, 130]),
                   (120, [70, 70]), (150, [130, 130]), (180, [70, 70])], EASE_IO)
    halo_o = anim([(0, 55), (30, 18), (60, 55), (90, 18), (120, 55), (150, 18), (180, 55)], EASE_IO)
    layers.append(layer(0, "halo", [group([ellipse([0, 0], [34, 34]), fill(GOLD_B, 100)],
                                          p=F, s=halo_s, o=halo_o)], P))

    # incoming sparks ride a subset of strands toward the focal point
    picks = list(range(1, 38, 3))
    for n, j in enumerate(picks):
        p0, c1, c2 = strands[j]
        t0 = int(n * P / len(picks)) % P

        def mk(shift, p0=p0, c1=c1, c2=c2, t0=t0):
            return layer(0, f"in-spark-{j}", [group([strand_shape(p0, c1, c2),
                                                     spark_trim(t0, 70, 16, EASE_IN),
                                                     stroke(GOLD_B, 1.6, 85)])], P, st_=shift)
        layers += with_wrap(mk, P)

    # static outgoing lines
    layers.append(layer(0, "out-main", [group([out_main, stroke(GOLD_A, 1.4, 90)])], P))
    layers.append(layer(0, "out-low", [group([out_low, stroke(SILVER, 0.8, 22)])], P))
    # static strands (the noise)
    for j, (p0, c1, c2) in enumerate(strands):
        op = 14 + (j * 7) % 16
        layers.append(layer(0, f"strand-{j}", [group([strand_shape(p0, c1, c2),
                                                     stroke(SILVER, 0.9, op)])], P))
    return comp("navore-signal", W, H, P, layers)


# ---------------------------------------------------------------------------
# 2. engine: one engine, four desks (2 x 2 matrix)
# ---------------------------------------------------------------------------
def build_engine():
    W = H = 560
    C = [280, 280]
    PH = 45                      # frames per quadrant
    P = PH * 4
    d = 150                      # node offset from the centre on each axis
    nodes = [[C[0] - d, C[1] - d], [C[0] + d, C[1] - d],
             [C[0] - d, C[1] + d], [C[0] + d, C[1] + d]]
    layers = []

    # star (on top)
    star_s = anim(sum([[(k * PH, [100, 100]), (k * PH + 8, [112, 112]), (k * PH + 22, [100, 100])]
                       for k in range(4)], []) + [(P, [100, 100])], EASE_OUT)
    layers.append(layer(0, "star", [group([star_path(30, 0.16), fill(GOLD_B, 100)], p=C, s=star_s)], P))
    layers.append(layer(0, "star-halo", [group([ellipse([0, 0], [96, 96]), fill(GOLD_B, 9)], p=C)], P))

    for k, n in enumerate(nodes):
        t0 = k * PH
        spoke = path([C, n])

        def mk(shift, spoke=spoke, t0=t0, k=k):
            return layer(0, f"spoke-spark-{k}", [group([spoke, spark_trim(t0 + 4, 18, 9, EASE_IN),
                                                        stroke(GOLD_B, 2, 100)])], P, st_=shift)
        layers += with_wrap(mk, P)

        arrive = t0 + 22
        ring_s = anim([(0, [100, 100]), (arrive, [100, 100]), (arrive + 26, [190, 190]), (P, [190, 190])], EASE_OUT)
        ring_o = anim([(0, 0), (arrive, 0), (arrive + 2, 70), (arrive + 26, 0), (P, 0)], EASE_OUT)
        layers.append(layer(0, f"ripple-{k}", [group([ellipse([0, 0], [22, 22]), stroke(GOLD_B, 1.2, 100)],
                                                     p=n, s=ring_s, o=ring_o)], P))
        core_o = anim([(0, 30), (arrive, 30), (arrive + 4, 100), (arrive + PH - 6, 100),
                       (arrive + PH + 6, 30), (P, 30)], EASE_IO) if arrive + PH + 6 <= P else \
            anim([(0, 100), (6, 30), (arrive, 30), (arrive + 4, 100), (P, 100)], EASE_IO)
        layers.append(layer(0, f"node-core-{k}", [group([ellipse([0, 0], [12, 12]), fill(GOLD_B, 100)],
                                                        p=n, o=core_o)], P))
        layers.append(layer(0, f"node-ring-{k}", [group([ellipse([0, 0], [30, 30]), stroke(GOLD_A, 1, 70)],
                                                        p=n)], P))
        layers.append(layer(0, f"spoke-{k}", [group([spoke, stroke(GOLD_A, 1, 38)])], P))

    # quadrant frames + axes (the matrix)
    for k, n in enumerate(nodes):
        layers.append(layer(0, f"quad-{k}", [group([rect(n, [236, 236], 26), stroke(SLATE, 1, 100)])], P))
    layers.append(layer(0, "axis-h", [group([path([[20, 280], [540, 280]]), stroke(SILVER, 0.8, 14)])], P))
    layers.append(layer(0, "axis-v", [group([path([[280, 20], [280, 540]]), stroke(SILVER, 0.8, 14)])], P))
    return comp("navore-engine", W, H, P, layers)


# ---------------------------------------------------------------------------
# 3. match: an email is read, a ship and a cargo are found, they meet
# ---------------------------------------------------------------------------
def build_match():
    W, H, P = 960, 420, 180
    layers = []
    rows_y = [70, 118, 166, 214, 262, 310, 358]
    RX, RW, RH = 190, 280, 30          # row centre x, width, height
    hot = {1: "ship", 4: "cargo"}       # which rows carry the hit
    SHIP, CARGO, MATCH = [640, 130], [640, 300], [850, 215]
    beam_y = anim([(0, 40), (90, 390), (P, 390)], LINEAR)
    beam_o = anim([(0, 0), (6, 90), (84, 90), (92, 0), (P, 0)], LINEAR)
    hit_t = {1: 22, 4: 64}

    # ---- match result (top layers)
    ring_s = anim([(0, [60, 60]), (118, [60, 60]), (136, [100, 100]), (P, [100, 100])], EASE_OUT)
    lock_o = anim([(0, 0), (118, 0), (130, 100), (160, 100), (176, 0), (P, 0)], EASE_IO)
    layers.append(layer(0, "match-star", [group([star_path(16, 0.16), fill(GOLD_B, 100)], p=MATCH)],
                        P, o=lock_o))
    layers.append(layer(0, "match-ring", [group([ellipse([0, 0], [64, 64]), stroke(GOLD_B, 1.4, 100)],
                                                p=MATCH, s=ring_s)], P, o=lock_o))
    rip_s = anim([(0, [100, 100]), (130, [100, 100]), (162, [180, 180]), (P, [180, 180])], EASE_OUT)
    rip_o = anim([(0, 0), (130, 0), (132, 60), (162, 0), (P, 0)], EASE_OUT)
    layers.append(layer(0, "match-ripple", [group([ellipse([0, 0], [64, 64]), stroke(GOLD_B, 1, 100)],
                                                  p=MATCH, s=rip_s, o=rip_o)], P))

    # ---- joining lines ship -> match, cargo -> match
    for name, src, t0 in (("join-ship", SHIP, 92), ("join-cargo", CARGO, 98)):
        pth = path([[src[0] + 80, src[1]], [MATCH[0] - 34, MATCH[1]]],
                   ins=[[0, 0], [-70, 0]], outs=[[70, 0], [0, 0]])
        e = anim([(0, 0), (t0, 0), (t0 + 26, 100), (P, 100)], EASE_IO)
        layers.append(layer(0, name, [group([pth, trim(0, e), stroke(GOLD_A, 1.4, 100)])], P, o=lock_o))

    # ---- sparks row -> ship / cargo
    for r, tgt in ((1, SHIP), (4, CARGO)):
        t0 = hit_t[r]
        start = [RX + RW / 2 + 6, rows_y[r]]
        end = [tgt[0] - 84, tgt[1]]
        pth = path([start, end], ins=[[0, 0], [-90, 0]], outs=[[90, 0], [0, 0]])
        layers.append(layer(0, f"spark-{r}", [group([pth, spark_trim(t0 + 4, 26, 10, EASE_IO),
                                                     stroke(GOLD_B, 2, 100)])], P))

    # ---- ship glyph (side view of a bulk carrier)
    def ship_shapes(col, op, w):
        hull = path([[-64, 4], [66, 4], [54, 22], [-56, 22]], closed=True)
        house = path([[-56, 4], [-56, -18], [-36, -18], [-36, 4]])
        funnel = path([[-50, -18], [-50, -28], [-43, -28], [-43, -18]])
        items = [hull, house, funnel]
        for x in (-14, 10, 34):
            items.append(path([[x, 4], [x, -16], [x + 14, -8]]))
        return [group(items + [stroke(col, w, op)], p=(0, 0))]

    def cargo_shapes(col, op, w):
        heap = path([[-50, 20], [0, -16], [50, 20]],
                    ins=[[0, 0], [-30, 0], [-22, -16]], outs=[[22, -16], [30, 0], [0, 0]])
        base = path([[-62, 20], [62, 20]])
        return [group([heap, base, stroke(col, w, op)])]

    lit_ship = anim([(0, 0), (hit_t[1] + 28, 0), (hit_t[1] + 36, 100), (164, 100), (176, 0), (P, 0)], EASE_IO)
    lit_cargo = anim([(0, 0), (hit_t[4] + 28, 0), (hit_t[4] + 36, 100), (164, 100), (176, 0), (P, 0)], EASE_IO)
    layers.append(layer(0, "ship-lit", ship_shapes(GOLD_B, 100, 1.6), P, p=SHIP, o=lit_ship))
    layers.append(layer(0, "cargo-lit", cargo_shapes(GOLD_B, 100, 1.6), P, p=CARGO, o=lit_cargo))
    layers.append(layer(0, "ship", ship_shapes(SILVER, 45, 1.2), P, p=SHIP))
    layers.append(layer(0, "cargo", cargo_shapes(SILVER, 45, 1.2), P, p=CARGO))
    for nm, c in (("ship-frame", SHIP), ("cargo-frame", CARGO)):
        layers.append(layer(0, nm, [group([rect(c, [168, 96], 18), stroke(SLATE, 1, 100)])], P))

    # ---- scan beam
    beam = [group([path([[RX - RW / 2 - 18, 0], [RX + RW / 2 + 18, 0]]), stroke(GOLD_B, 1.2, 100)]),
            group([rect([RX, -9], [RW + 36, 18], 2), fill(GOLD_B, 7)])]
    layers.append(layer(0, "beam", beam, P, p={"a": 1, "k": [
        {"t": 0, "s": [0, 40, 0], "o": LINEAR[0], "i": LINEAR[1]},
        {"t": 90, "s": [0, 390, 0]}]}, o=beam_o))

    # ---- inbox rows
    rnd = random.Random(3)
    for r, y in enumerate(rows_y):
        items = [rect([RX, y], [RW, RH], 7)]
        lit = None
        if r in hot:
            t0 = hit_t[r]
            lit = anim([(0, 0), (t0, 0), (t0 + 6, 100), (164, 100), (176, 0), (P, 0)], EASE_IO)
        bars = []
        x = RX - RW / 2 + 16
        for wbar in (rnd.uniform(40, 70), rnd.uniform(60, 110), rnd.uniform(30, 60)):
            bars.append(path([[x, y], [x + wbar, y]]))
            x += wbar + 12
        layers.append(layer(0, f"row-{r}", [group(items + [stroke(SLATE, 1, 100)]),
                                             group(bars + [stroke(SILVER, 3, 22)])], P))
        if lit:
            layers.insert(0, layer(0, f"row-{r}-lit", [group([rect([RX, y], [RW, RH], 7),
                                                              stroke(GOLD_A, 1.2, 100), fill(GOLD_B, 6)])],
                                   P, o=lit))
    return comp("navore-match", W, H, P, layers)


# ---------------------------------------------------------------------------
# 4. back-to-back: the sale closes the ring before the purchase
# ---------------------------------------------------------------------------
def build_b2b():
    W = H = 320
    C, R, K = [160, 160], 112, 0.5523
    P = 150
    top, bot = [C[0], C[1] - R], [C[0], C[1] + R]
    right = [C[0] + R, C[1]]
    left = [C[0] - R, C[1]]
    sell = path([top, right, bot],
                ins=[[0, 0], [0, -R * K], [R * K, 0]], outs=[[R * K, 0], [0, R * K], [0, 0]])
    buy = path([bot, left, top],
               ins=[[0, 0], [0, R * K], [-R * K, 0]], outs=[[-R * K, 0], [0, -R * K], [0, 0]])
    fade = anim([(0, 100), (122, 100), (146, 0), (P, 0)], EASE_IO)
    layers = []
    lock_s = anim([(0, [40, 40]), (62, [40, 40]), (80, [100, 100]), (P, [100, 100])], EASE_OUT)
    lock_o = anim([(0, 0), (62, 0), (74, 100), (122, 100), (146, 0), (P, 0)], EASE_IO)
    layers.append(layer(0, "lock", [group([star_path(26, 0.16), fill(GOLD_B, 100)], p=C, s=lock_s)], P, o=lock_o))
    rip_s = anim([(0, [100, 100]), (70, [100, 100]), (110, [150, 150]), (P, [150, 150])], EASE_OUT)
    rip_o = anim([(0, 0), (70, 0), (72, 45), (110, 0), (P, 0)], EASE_OUT)
    layers.append(layer(0, "ripple", [group([ellipse([0, 0], [2 * R, 2 * R]), stroke(GOLD_B, 1, 100)],
                                            p=C, s=rip_s, o=rip_o)], P))
    joint_o = anim([(0, 0), (64, 0), (72, 100), (122, 100), (146, 0), (P, 0)], EASE_IO)
    for nm, p in (("joint-top", top), ("joint-bot", bot)):
        layers.append(layer(0, nm, [group([ellipse(p, [9, 9]), fill(COPPER, 100)])], P, o=joint_o))
    layers.append(layer(0, "sell", [group([sell, trim(0, anim([(0, 0), (6, 0), (38, 100), (P, 100)], EASE_IO)),
                                           stroke(GOLD_B, 2.2, 100)])], P, o=fade))
    layers.append(layer(0, "buy", [group([buy, trim(0, anim([(0, 0), (36, 0), (66, 100), (P, 100)], EASE_IO)),
                                          stroke(SILVER, 2.2, 85)])], P, o=fade))
    layers.append(layer(0, "track", [group([ellipse(C, [2 * R, 2 * R]), stroke(SLATE, 1, 100)])], P))
    return comp("navore-back-to-back", W, H, P, layers)


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for name, fn in (("signal", build_signal), ("engine", build_engine),
                     ("match", build_match), ("back-to-back", build_b2b)):
        data = fn()
        p = os.path.join(OUT, f"{name}.json")
        with open(p, "w") as f:
            json.dump(data, f, separators=(",", ":"))
        print(f"{name:14} {os.path.getsize(p):>7} bytes  {data['w']}x{data['h']}  "
              f"{data['op']} frames  {len(data['layers'])} layers")
