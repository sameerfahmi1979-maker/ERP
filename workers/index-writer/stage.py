"""Stage only the eight enrolled files. Never ship the source directory or credentials."""
import hashlib
import io
from pathlib import Path
import re
import sys
import tarfile

PIN = "9d26493a95a7c53a6b424e63d2ceacc64ad4b8d91096d412da8f584df11a612b"
ENTRY = "Invoke-StandingIndexCycle.ps1"


def stage(source, output):
    data = Path(source).read_bytes()
    if hashlib.sha256(data).hexdigest() != PIN:
        raise ValueError("Unrecognized private deployment package")
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        files = {m.name: archive.extractfile(m).read() for m in archive
                 if m.isfile() and re.fullmatch(r"[A-Za-z0-9.]+", m.name.replace("-", ""))}
    if len(files) != 8 or "Dockerfile" not in files:
        raise ValueError("Invalid package")
    old = files[ENTRY].decode("utf-8-sig")
    template = Path(__file__).with_name(ENTRY).read_text(encoding="utf-8-sig")
    for key, pattern in {
        "SERVICE": r"\$service='([a-f0-9-]{36})'",
        "PROJECT": r"RAILWAY_PROJECT_ID -ne '([a-f0-9-]{36})'",
        "ENVIRONMENT": r"RAILWAY_ENVIRONMENT_ID -ne '([a-f0-9-]{36})'",
        "REF": r"https://([a-z0-9]{20})\.supabase\.co/",
    }.items():
        value = re.search(pattern, old)[1]
        template = template.replace("__" + key + "__", value)
    if "__" in template:
        raise ValueError("Incomplete deployment bindings")
    files[ENTRY] = template.encode()
    target = Path(output)
    target.mkdir(exist_ok=False)
    for name, content in files.items():
        (target / name).write_bytes(content)
    print("Staged eight files. Launcher SHA256", hashlib.sha256(files[ENTRY]).hexdigest())


if __name__ == "__main__":
    stage(*sys.argv[1:])
