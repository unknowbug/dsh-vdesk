#!/usr/bin/env python3
"""vdesk_atspi.py — AT-SPI accessibility-tree helper for dsh-vdesk.

Talks to the AT-SPI accessibility bus through python3-dbus (dbus-python), so it does not
need the GI Atspi typelib. Role names come from libatspi's atspi_role_get_name() via ctypes.

Commands:
  tree     --rect x,y,w,h [--title T]... [--titles-from-wmctrl] [--rect-relative]
           [--max-depth D] [--max-nodes N] [--text T] [--role R] [--limit N] [--actions]
  find     same as tree but returns matches under the "matches" key
  doaction --bus B --path P --index I   (perform an AT-SPI action, e.g. click/press)

Output is always a single JSON object on stdout.
"""
import argparse
import ctypes
import json
import os
import subprocess
import sys

try:
    import dbus
except Exception as e:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "python3-dbus is not available: %s" % e}))
    sys.exit(0)

ROLE_LIB = None


def role_name(role):
    global ROLE_LIB
    if ROLE_LIB is None:
        try:
            ROLE_LIB = ctypes.CDLL("libatspi.so.0")
            ROLE_LIB.atspi_role_get_name.restype = ctypes.c_char_p
            ROLE_LIB.atspi_role_get_name.argtypes = [ctypes.c_int]
        except Exception:
            ROLE_LIB = False
    if ROLE_LIB:
        try:
            n = ROLE_LIB.atspi_role_get_name(int(role))
            if n:
                return n.decode("utf-8", "replace")
        except Exception:
            pass
    return "role_%d" % int(role)


def connect():
    # Prefer an explicit accessibility-bus address (used by the private Wayland session);
    # otherwise ask the session bus for the org.a11y.Bus address.
    addr = os.environ.get("AT_SPI_BUS_ADDRESS")
    if not addr:
        sess = dbus.SessionBus()
        a11y = sess.get_object("org.a11y.Bus", "/org/a11y/bus")
        addr = str(a11y.GetAddress(dbus_interface="org.a11y.Bus"))
    return dbus.bus.BusConnection(addr)


def parse_rect(s):
    p = [int(float(v)) for v in s.split(",")]
    if len(p) != 4:
        raise ValueError("rect must be x,y,w,h")
    return p


def intersect(a, b):
    x1 = max(a[0], b[0])
    y1 = max(a[1], b[1])
    x2 = min(a[0] + a[2], b[0] + b[2])
    y2 = min(a[1] + a[3], b[1] + b[3])
    return x2 > x1 and y2 > y1


def wmctrl_titles():
    try:
        out = subprocess.run(["wmctrl", "-l"], capture_output=True, text=True, timeout=4).stdout
    except Exception:
        return []
    titles = []
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) >= 4:
            titles.append(parts[3].strip())
    return titles


def props_get(obj, key, timeout=2):
    return obj.Get("org.a11y.atspi.Accessible", key, dbus_interface="org.freedesktop.DBus.Properties", timeout=timeout)


def extents_of(obj, timeout=2):
    e = obj.GetExtents(0, dbus_interface="org.a11y.atspi.Component", timeout=timeout)
    return [int(e[0]), int(e[1]), int(e[2]), int(e[3])]


def actions_of(obj, timeout=2):
    try:
        arr = obj.GetActions(dbus_interface="org.a11y.atspi.Action", timeout=timeout)
        return [str(a[0]) for a in arr]
    except Exception:
        return []


def walk(bus, rect, titles, max_depth, max_nodes, text, role, limit, with_actions, rect_relative=False):
    root = bus.get_object("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root")
    apps = root.GetChildren(dbus_interface="org.a11y.atspi.Accessible", timeout=3)
    nodes = []
    visited = 0
    truncated = False
    limit_reached = False
    text_l = (text or "").lower()
    role_l = (role or "").lower()

    for app in apps:
        busname, path = str(app[0]), str(app[1])
        try:
            aobj = bus.get_object(busname, path)
            appname = str(props_get(aobj, "Name"))
            kids = aobj.GetChildren(dbus_interface="org.a11y.atspi.Accessible", timeout=2)
        except Exception:
            continue

        # Match top-level frames to the display's windows. When titles are known, the frame
        # name must equal one of them; do NOT fall back to empty names, or :0 apps with empty
        # frame names would leak in. Without titles, require the frame to intersect rect.
        pre = []
        for k in kids:
            try:
                ko = bus.get_object(str(k[0]), str(k[1]))
                kn = str(props_get(ko, "Name"))
                kext = extents_of(ko)
            except Exception:
                continue
            if titles:
                ok = kn in titles
            else:
                ok = intersect(kext, rect)
            if ok:
                # Some toolkits (e.g. zenity/GTK) report window-relative extents starting at
                # 0,0 while the window itself sits at rect's origin: offset the subtree.
                offset = [rect[0], rect[1]] if rect_relative else ([0, 0] if intersect(kext, rect) else [rect[0], rect[1]])
                pre.append((k, offset))
        if not pre:
            continue

        stack = [(k, 0, off) for k, off in reversed(pre)]
        while stack:
            k, depth, offset = stack.pop()
            if visited >= max_nodes:
                truncated = True
                break
            if depth > max_depth:
                continue
            visited += 1
            busname2, path2 = str(k[0]), str(k[1])
            try:
                o = bus.get_object(busname2, path2)
                role_num = int(o.GetRole(dbus_interface="org.a11y.atspi.Accessible", timeout=2))
                rname = role_name(role_num)
                name = str(props_get(o, "Name"))
                cc = int(props_get(o, "ChildCount"))
                ext = extents_of(o)
                ext = [ext[0] + offset[0], ext[1] + offset[1], ext[2], ext[3]]
            except Exception:
                continue

            if (not text_l or text_l in name.lower()) and (not role_l or role_l == rname.lower()):
                node = {
                    "bus": busname2,
                    "path": path2,
                    "app": appname,
                    "role": rname,
                    "name": name,
                    "extents": ext,
                    "childCount": cc,
                    "depth": depth,
                }
                if with_actions:
                    node["actions"] = actions_of(o)
                nodes.append(node)
                if limit and len(nodes) >= limit:
                    limit_reached = True
                    break

            if cc > 0 and depth < max_depth:
                try:
                    ch = o.GetChildren(dbus_interface="org.a11y.atspi.Accessible", timeout=2)
                    for c in reversed(ch):
                        stack.append((c, depth + 1, offset))
                except Exception:
                    pass

        if truncated or limit_reached:
            break

    return nodes, visited, truncated, limit_reached


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["tree", "find", "doaction"])
    ap.add_argument("--rect")
    ap.add_argument("--title", action="append", default=[])
    ap.add_argument("--titles-from-wmctrl", action="store_true")
    ap.add_argument("--rect-relative", action="store_true")
    ap.add_argument("--max-depth", type=int, default=6)
    ap.add_argument("--max-nodes", type=int, default=400)
    ap.add_argument("--text")
    ap.add_argument("--role")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--actions", action="store_true")
    ap.add_argument("--bus")
    ap.add_argument("--path")
    ap.add_argument("--index", type=int)
    args = ap.parse_args()

    try:
        bus = connect()
    except Exception as e:
        print(json.dumps({"ok": False, "error": "cannot connect to AT-SPI bus: %s" % e}))
        return

    if args.mode == "doaction":
        try:
            obj = bus.get_object(args.bus, args.path)
            ok = bool(obj.DoAction(int(args.index), dbus_interface="org.a11y.atspi.Action", timeout=3))
            print(json.dumps({"ok": ok}))
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e)}))
        return

    if not args.rect:
        print(json.dumps({"ok": False, "error": "--rect is required"}))
        return
    rect = parse_rect(args.rect)
    titles = list(args.title)
    if args.titles_from_wmctrl:
        titles += [t for t in wmctrl_titles() if t not in titles]
        if not titles:
            # no managed windows on this display: never fall back to rect-only matching,
            # or apps living on the human's :0 would leak into the tree.
            key = "matches" if args.mode == "find" else "nodes"
            print(json.dumps({"ok": True, key: [], "visited": 0, "truncated": False, "limitReached": False, "reason": "no windows on display"}))
            return

    try:
        nodes, visited, truncated, limit_reached = walk(
            bus, rect, titles, args.max_depth, args.max_nodes, args.text, args.role, args.limit, args.actions, args.rect_relative
        )
    except Exception as e:
        print(json.dumps({"ok": False, "error": "walk failed: %s" % e}))
        return

    if args.mode == "find":
        out = {"ok": True, "matches": nodes, "visited": visited, "truncated": truncated, "limitReached": limit_reached}
    else:
        out = {"ok": True, "nodes": nodes, "visited": visited, "truncated": truncated, "limitReached": limit_reached}
    print(json.dumps(out))


if __name__ == "__main__":
    main()