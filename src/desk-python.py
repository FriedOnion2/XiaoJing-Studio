"""Isolated text/analysis subset. The parent owns all real filesystem access."""
import ast
import io
import json
import math
import statistics
import sys
from types import SimpleNamespace

request = json.load(sys.stdin)
files = request["files"]
writes = {}
output = io.StringIO()


def emit(*args, sep=" ", end="\n"):
    remaining = 16384 - output.tell()
    if remaining > 0:
        output.write((sep.join(map(str, args)) + end)[:remaining])


class DeskText(io.StringIO):
    def __init__(self, name, mode="r", encoding="utf-8"):
        self.name = str(name).replace("\\", "/").removeprefix("./")
        self.mode = mode.replace("t", "")
        if self.mode not in ("r", "w", "a"):
            raise ValueError("Only text r/w/a supported")
        if self.mode == "r" and self.name not in writes and self.name not in files:
            raise FileNotFoundError(self.name)
        super().__init__("" if self.mode == "w" else writes.get(self.name, files.get(self.name, "")))
        if self.mode == "a":
            self.seek(0, 2)
        if self.mode == "w":
            writes[self.name] = ""

    def write(self, text):
        if self.mode == "r":
            raise ValueError("Read only")
        count = super().write(text)
        writes[self.name] = self.getvalue()
        return count


modules = {
    "math": SimpleNamespace(**{k: v for k, v in vars(math).items() if not k.startswith("_")}),
    "statistics": SimpleNamespace(mean=statistics.mean, median=statistics.median, stdev=statistics.stdev),
    "json": SimpleNamespace(load=json.load, loads=json.loads, dump=json.dump, dumps=json.dumps),
    "sys": SimpleNamespace(stdin=io.StringIO(json.dumps(request["input"]))),
}


def safe_import(name, *args):
    return modules[name]


allowed = "abs all any bool dict enumerate float int len list map max min range reversed round set sorted str sum tuple zip filter pow chr ord divmod".split()
builtins = {name: getattr(sys.modules["builtins"], name) for name in allowed}
builtins.update(print=emit, open=DeskText, __import__=safe_import)
scope = {"__builtins__": builtins, "input": request["input"]}
tree = ast.parse(request["code"])
for node in ast.walk(tree):
    if isinstance(node, (ast.ClassDef, ast.ImportFrom, ast.AsyncFunctionDef, ast.Global, ast.Nonlocal)):
        raise ValueError("Unsupported Python statement")
    if isinstance(node, ast.Import) and any(a.name not in modules for a in node.names):
        raise ValueError("Unsupported module")
    if isinstance(node, ast.Name) and node.id.startswith("_"):
        raise ValueError("Private name")
    if isinstance(node, ast.Attribute) and (node.attr.startswith("_") or node.attr in ("format", "format_map")
                                            or not isinstance(node.ctx, ast.Load)):
        raise ValueError("Unsupported attribute")
program = compile(tree, "<desk>", "exec")


def guard(event, args):
    if event == "exec" and args[0] is program:
        return
    if event in ("open", "exec", "compile", "import", "subprocess.Popen") or event.startswith(
            ("os.", "socket.", "ctypes.", "sys.", "winreg.")):
        raise PermissionError("Host access denied")


sys.addaudithook(guard)
exec(program, scope)
json.dump(dict(stdout=output.getvalue(), stderr="", writes=writes), sys.stdout)
