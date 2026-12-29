"""Isolated creative subset. The parent owns all real filesystem access."""
import ast
import io
import json
import base64, collections, colorsys, datetime, functools, html, itertools
import random, re, string, struct, textwrap, zlib, time
import math
import statistics
import sys
from types import SimpleNamespace

request = json.load(sys.stdin)
files = request["files"]
writes = {}
binary = {}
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


class DeskBytes(io.BytesIO):
    def write(self, data):
        if self.tell() + len(data) > 4194304:
            raise ValueError("Media exceeds 4 MB")
        return super().write(data)

    # Keep the buffer available until the parent collects all writes.
    def close(self):
        pass


def desk_open(name, mode="r", encoding="utf-8"):
    if mode == "wb":
        key = str(name).replace("\\", "/").removeprefix("./")
        binary[key] = DeskBytes()
        return binary[key]
    return DeskText(name, mode, encoding)


def expose(module, names):
    return SimpleNamespace(**{n: getattr(module, n) for n in names.split() if hasattr(module, n)})


modules = {
    "random": expose(random, "random randint randrange choice choices sample shuffle seed uniform gauss getrandbits Random"),
    "datetime": expose(datetime, "date datetime time timedelta timezone UTC"),
    "re": expose(re, "compile match search fullmatch findall finditer split sub subn escape IGNORECASE I M S MULTILINE DOTALL"),
    "collections": expose(collections, "Counter defaultdict deque OrderedDict ChainMap"),
    "itertools": SimpleNamespace(**{k: v for k, v in vars(itertools).items() if not k.startswith("_")}),
    "colorsys": expose(colorsys, "rgb_to_hsv hsv_to_rgb rgb_to_hls hls_to_rgb rgb_to_yiq yiq_to_rgb"),
    "base64": expose(base64, "b64encode b64decode urlsafe_b64encode urlsafe_b64decode b32encode b32decode b16encode b16decode"),
    "struct": expose(struct, "pack unpack pack_into unpack_from iter_unpack calcsize Struct"),
    "zlib": expose(zlib, "compress compressobj crc32 adler32 Z_DEFAULT_COMPRESSION Z_BEST_COMPRESSION"),
    "io": SimpleNamespace(BytesIO=io.BytesIO, StringIO=io.StringIO),
    "functools": expose(functools, "reduce partial lru_cache cache cmp_to_key"),
    "string": expose(string, "ascii_letters ascii_uppercase ascii_lowercase digits hexdigits octdigits punctuation whitespace printable capwords"),
    "textwrap": expose(textwrap, "wrap fill shorten dedent indent TextWrapper"),
    "html": expose(html, "escape unescape"),
    "math": SimpleNamespace(**{k: v for k, v in vars(math).items() if not k.startswith("_")}),
    "statistics": SimpleNamespace(mean=statistics.mean, median=statistics.median, stdev=statistics.stdev),
    "json": SimpleNamespace(load=json.load, loads=json.loads, dump=json.dump, dumps=json.dumps),
    "sys": SimpleNamespace(stdin=io.StringIO(json.dumps(request["input"]))),
}


try:
    from PIL import Image, ImageDraw, ImageColor, PngImagePlugin
    Image.preinit()
except ImportError:
    pass
else:
    # Never expose Pillow's path-based loaders, plugins or native image handles.
    class Canvas:
        def __init__(self, mode, size, color=0):
            w, h = size
            if mode not in ("RGB", "RGBA", "L") or not (0 < w <= 4096 and 0 < h <= 4096):
                raise ValueError("Invalid canvas")
            self._image = Image.new(mode, (w, h), color)
            self.size = self._image.size
            self.width, self.height = self.size

        def putpixel(self, xy, value):
            self._image.putpixel(xy, value)

        def save(self, fp, format="PNG"):
            if str(format).upper() != "PNG":
                raise ValueError("PNG only")
            out = desk_open(fp, "wb") if isinstance(fp, str) else fp
            if not isinstance(out, io.BytesIO):
                raise ValueError("In-memory output only")
            self._image.save(out, format="PNG")

    def draw(canvas):
        return expose(ImageDraw.Draw(canvas._image), "line point rectangle rounded_rectangle polygon ellipse chord arc pieslice")

    modules["PIL.Image"] = SimpleNamespace(new=Canvas)
    modules["PIL.ImageDraw"] = SimpleNamespace(Draw=draw)
    modules["PIL"] = SimpleNamespace(Image=modules["PIL.Image"], ImageDraw=modules["PIL.ImageDraw"])


def safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level or name not in modules:
        raise ImportError(name)
    return modules[name if fromlist else name.split(".")[0]]


allowed = "abs all any bool dict enumerate float int len list map max min range reversed round set sorted str sum tuple zip filter pow chr ord divmod bytes bytearray hex bin oct isinstance object property staticmethod classmethod slice next iter repr Exception ValueError TypeError KeyError".split()
builtins = {name: getattr(sys.modules["builtins"], name) for name in allowed}
builtins.update(print=emit, open=desk_open, __build_class__=__build_class__, __import__=safe_import)
scope = {"__name__": "desk", "__builtins__": builtins, "input": request["input"]}
tree = ast.parse(request["code"])
for node in ast.walk(tree):
    if isinstance(node, (ast.AsyncFunctionDef, ast.Global, ast.Nonlocal)):
        raise ValueError("Unsupported Python statement")
    if isinstance(node, ast.Import) and any(a.name not in modules for a in node.names):
        raise ValueError("Unsupported module")
    if isinstance(node, ast.ImportFrom) and (node.level or node.module not in modules or
            any(a.name.startswith("_") or a.name == "*" for a in node.names)):
        raise ValueError("Unsupported import")
    if isinstance(node, ast.alias) and (node.asname or "").startswith("_"):
        raise ValueError("Private alias")
    if isinstance(node, ast.ClassDef) and (node.name.startswith("_") or node.keywords):
        raise ValueError("Unsupported class")
    if isinstance(node, ast.FunctionDef) and node.name.startswith("_") and node.name != "__init__":
        raise ValueError("Private method")
    if isinstance(node, getattr(ast, "MatchClass", ())) and any(a.startswith("_") for a in node.kwd_attrs):
        raise ValueError("Private attribute")
    if isinstance(node, ast.Name) and node.id.startswith("_"):
        raise ValueError("Private name")
    if isinstance(node, ast.Attribute) and (node.attr.startswith("_") or node.attr in ("format", "format_map")):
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
json.dump(dict(stdout=output.getvalue(), stderr="", writes=writes, binaryWrites={k: base64.b64encode(v.getvalue()).decode("ascii") for k, v in binary.items()}), sys.stdout)
