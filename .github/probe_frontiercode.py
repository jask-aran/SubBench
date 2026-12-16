import json, re, sys
html = open(sys.argv[1], encoding="utf-8").read()
chunks = [json.loads('"' + m + '"') for m in re.findall(r'self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)', html)]
flight = "".join(chunks)
print("flight chars", len(flight), "chunks", len(chunks))
for needle in ["lab_colors", "new_score", "v2_0", "v1_1", "\"subsets\"", "\"harness\""]:
    print(needle, "page:", html.count(needle), "flight:", flight.count(needle))
def enclosing(text, idx):
    depth = 0
    for i in range(idx, -1, -1):
        c = text[i]
        if c == "}": depth += 1
        elif c == "{":
            if depth == 0:
                dec = json.JSONDecoder()
                try:
                    obj, end = dec.raw_decode(text, i)
                    return i, obj
                except Exception:
                    pass
            else:
                depth -= 1
    return None, None
src = flight if "lab_colors" in flight else html
idx = src.find("lab_colors")
if idx < 0:
    print("no lab_colors; context around new_score:")
    j = src.find("new_score"); print(src[max(0,j-1500):j+500]); sys.exit()
# climb to the largest enclosing object containing version keys
start, obj = enclosing(src, idx)
for _ in range(6):
    if obj is None or start is None or start == 0: break
    s2, o2 = enclosing(src, start - 1)
    if o2 is None: break
    start, obj = s2, o2
    if any(k.startswith("v") and "_" in k for k in obj): break
def shape(o, d=0, maxd=3):
    pad = "  " * d
    if isinstance(o, dict):
        for k, v in list(o.items())[:25]:
            t = type(v).__name__
            n = len(v) if isinstance(v, (list, dict)) else repr(v)[:60]
            print(f"{pad}{k}: {t} {n}")
            if d < maxd and isinstance(v, dict): shape(v, d + 1, maxd)
            if d < maxd and isinstance(v, list) and v and isinstance(v[0], dict):
                print(f"{pad}  [0]:"); shape(v[0], d + 2, maxd)
shape(obj)
print("context before object:", src[max(0,start-300):start])
