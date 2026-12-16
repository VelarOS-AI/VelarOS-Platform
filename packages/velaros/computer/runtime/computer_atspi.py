"""X11 的 AT-SPI 语义操作。只向绑定的应用对象发消息，不向桌面发送输入。"""
from __future__ import annotations

import time
from dataclasses import dataclass

from computer_helper_common import ComputerHelperError

ROOT = ("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root")
ACCESSIBLE = "org.a11y.atspi.Accessible"
ACTION = "org.a11y.atspi.Action"
COMPONENT = "org.a11y.atspi.Component"
EDITABLE = "org.a11y.atspi.EditableText"
DBUS = ("org.freedesktop.DBus", "/org/freedesktop/DBus")
# AtspiStateType 的位序；GetState 返回两个 uint32。
DEFUNCT, EDITABLE_STATE, ENABLED, STALE = 6, 7, 8, 27
MAX_ROOTS = 256


@dataclass(frozen=True)
class Element:
    ref: tuple
    window: tuple
    pid: int
    ancestors: tuple = ()


class AtSpi:
    def __init__(self, call):
        self.call = call

    @classmethod
    def connect(cls):
        from jeepney import DBusAddress, new_method_call
        from jeepney.io.blocking import open_dbus_connection
        from jeepney.wrappers import unwrap_msg

        def request(bus, ref, interface, method, signature=None, body=()):
            name, path = ref
            address = DBusAddress(path, bus_name=name, interface=interface)
            message = new_method_call(address, method, signature, body)
            reply = bus.send_and_get_reply(message, timeout=0.8)
            return unwrap_msg(reply)[0]

        with open_dbus_connection() as session:
            address = request(session, ("org.a11y.Bus", "/org/a11y/bus"), "org.a11y.Bus", "GetAddress")
        if not address.startswith("unix:"):
            raise ComputerHelperError("UNAVAILABLE", "Local AT-SPI bus required")
        bus = open_dbus_connection(address)
        try:
            request(bus, ROOT, ACCESSIBLE, "GetChildren")
        except Exception:
            bus.close()
            raise
        return cls(lambda *args: request(bus, *args))

    def _property(self, ref, name, interface=ACCESSIBLE):
        return self.call(ref, "org.freedesktop.DBus.Properties", "Get", "ss", (interface, name))[1]

    def _pid(self, ref):
        return self.call(DBUS, DBUS[0], "GetConnectionUnixProcessID", "s", (ref[0],))

    def _bounds(self, ref):
        x, y, width, height = self.call(ref, COMPONENT, "GetExtents", "u", (0,))
        return {"x": x, "y": y, "width": width, "height": height}

    def root(self, info):
        # 根节点由 registry 枚举；拒绝同进程内无法辨别的重复窗口。
        pid = info["processId"]
        if pid <= 0:
            raise ComputerHelperError("UNAVAILABLE", "No X11 process identity")
        matches = []
        deadline = time.monotonic() + 3
        apps = self.call(ROOT, ACCESSIBLE, "GetChildren")
        if len(apps) > MAX_ROOTS:
            raise ComputerHelperError("LIMIT", "Too many AT-SPI applications")
        for app in apps:
            if time.monotonic() > deadline:
                raise ComputerHelperError("TIMEOUT", "AT-SPI window lookup timed out")
            if not app[0].startswith(":") or self._pid(app) != pid:
                continue
            windows = self.call(app, ACCESSIBLE, "GetChildren")
            if len(windows) > MAX_ROOTS:
                raise ComputerHelperError("LIMIT", "Too many AT-SPI windows")
            for ref in windows:
                if time.monotonic() > deadline:
                    raise ComputerHelperError("TIMEOUT", "AT-SPI window lookup timed out")
                if (ref[0] == app[0] and self._property(ref, "Name") == info["title"]
                        and self._bounds(ref) == info["bounds"]):
                    matches.append(Element(ref, ref, pid))
        if len(matches) != 1:
            raise ComputerHelperError("UNAVAILABLE", "No unique AT-SPI window for this X11 window")
        return matches[0]

    def children(self, element):
        refs = self.call(element.ref, ACCESSIBLE, "GetChildren")
        chain = (element.ref,) + element.ancestors
        if any(ref[0] != element.window[0] or ref in chain for ref in refs):
            raise ComputerHelperError("CONFLICT", "Unexpected AT-SPI subtree identity")
        return [Element(ref, element.window, element.pid, chain) for ref in refs[:501]]

    def _state(self, ref):
        states = self.call(ref, ACCESSIBLE, "GetState")[0]
        if states & ((1 << DEFUNCT) | (1 << STALE)):
            raise ComputerHelperError("CONFLICT", "Expired AT-SPI object")
        return states

    def describe_element(self, element):
        ref = element.ref
        interfaces = self.call(ref, ACCESSIBLE, "GetInterfaces")
        bounds = self._bounds(ref) if COMPONENT in interfaces else dict(x=0, y=0, width=0, height=0)
        return {"role": self.call(ref, ACCESSIBLE, "GetRoleName"),
                "name": self._property(ref, "Name")[:512], "automationId": ref[1][:256],
                "enabled": bool(self._state(ref) & (1 << ENABLED)), "bounds": bounds}

    def _validate(self, element, interface):
        ref = element.ref
        if self._pid(ref) != element.pid:
            raise ComputerHelperError("CONFLICT", "AT-SPI process changed")
        for parent in element.ancestors:
            if self._property(ref, "Parent") != parent:
                raise ComputerHelperError("CONFLICT", "AT-SPI control changed windows")
            ref = parent
        if ref != element.window or interface not in self.call(element.ref, ACCESSIBLE, "GetInterfaces"):
            raise ComputerHelperError("UNAVAILABLE", "Unsupported AT-SPI control")
        states = self._state(element.ref)
        if not states & (1 << ENABLED):
            raise ComputerHelperError("UNAVAILABLE", "Disabled AT-SPI control")
        return states

    def invoke(self, element):
        self._validate(element, ACTION)
        # GetActions 返回本地化文案，不能拿它决定要执行的动作。
        count = self._property(element.ref, "NActions", ACTION)
        if not 1 <= count <= 16:
            raise ComputerHelperError("UNAVAILABLE", "Unsupported AT-SPI action count")
        indexes = [i for i in range(count) if self.call(
            element.ref, ACTION, "GetName", "i", (i,)).lower() in ("click", "press", "activate")]
        if len(indexes) != 1 or not self.call(element.ref, ACTION, "DoAction", "i", (indexes[0],)):
            raise ComputerHelperError("UNAVAILABLE", "No unique supported AT-SPI activation")

    def set_value(self, element, value):
        states = self._validate(element, EDITABLE)
        if not states & (1 << EDITABLE_STATE) or not self.call(element.ref, EDITABLE, "SetTextContents", "s", (value,)):
            raise ComputerHelperError("UNAVAILABLE", "AT-SPI control refused text replacement")
