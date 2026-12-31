"""Freeze the offline worker. No system Python is needed on users' machines."""
from importlib.metadata import distributions
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import sysconfig

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUT = ROOT / "apps/desktop/src-tauri/engine"
BUILD = ROOT / "target/signatures"
os.environ["PYINSTALLER_CONFIG_DIR"] = str(BUILD/"cache")
BUILD.mkdir(parents=True, exist_ok=True)
binary = "signatures.exe" if sys.platform == "win32" else "signatures"
command = [
    sys.executable, "-m", "PyInstaller", "--onedir", "-y", "--noupx",
    "--name", "signatures", "--distpath", str(OUT), "--specpath", str(BUILD),
    "--workpath", str(BUILD/"work"), "--log-level", "WARN",
    "--exclude-module", "tkinter", "--exclude-module", "unittest",
    "--exclude-module", "pydoc", "--exclude-module", "IPython",
    "--exclude-module", "pytest", "--collect-data", "pyhanko",
]
# pyHanko only reads XML metadata, with lxml.etree.
for part in ("builder", "html", "isoschematron", "objectify", "sax"):
    command += ["--exclude-module", f"lxml.{part}"]
if sys.platform != "linux":
    command += ["--exclude-module", "pkcs11", "--exclude-module", "pyhanko.sign.pkcs11"]
subprocess.run(command+[str(HERE/"worker.py")], check=True)
stage = OUT/"signatures"
# Tauri copies resources as files. Do not rely on symbolic links at runtime.
links = [(p, p.resolve(strict=True)) for p in stage.rglob("*") if p.is_symlink()]
for path, target in links:
    path.unlink()
    if target.is_file():
        shutil.copy2(target, path)
    elif path.name not in ("Current", "Resources"):
        raise ValueError(f"Unexpected link {path.name}")
# Without its links, a Mac framework holds two more copies of the Python library.
# The program loads the one beside it.
framework = stage/"_internal/Python.framework"
if framework.exists():
    if not (stage/"_internal/Python").is_file():
        raise ValueError("The Python library is missing")
    shutil.rmtree(framework)
result = subprocess.check_output([stage/binary, "verify", ROOT/"apps/desktop/public/alpine.pdf"],
                                 stdin=subprocess.DEVNULL)
if json.loads(result).get("signatures") != []:
    raise ValueError("The signature engine did not accept the PDF sample.")
license_dir = OUT/"licenses/signatures"
license_dir.mkdir(parents=True, exist_ok=True)
(license_dir/"SOURCE").write_text("https://pypi.org/project/pyHanko/\n")
license_file = Path(sysconfig.get_path("stdlib"))/"LICENSE.txt"
if license_file.exists():
    shutil.copyfile(license_file, license_dir/"Python.txt")
for dist in distributions():
    for idx, file in enumerate(dist.files or []):
        if ".dist-info/" not in str(file) or not file.name.lower().startswith(
                ("license", "copying", "notice")):
            continue
        target = license_dir / f"{dist.name}-{dist.version}-{idx}-{file.name}"
        shutil.copyfile(file.locate(), target)
