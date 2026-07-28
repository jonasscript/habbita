from datetime import datetime
import json
from pathlib import Path

from cryptography.fernet import Fernet


class StateStorage:
    def __init__(self, path: Path, encryption_key: str | None = None):
        self.path = path
        self.encryption_key = encryption_key.strip() if encryption_key else None

    @property
    def effective_path(self) -> Path:
        if self.encryption_key and self.path.suffix != ".enc":
            return self.path.with_suffix(self.path.suffix + ".enc")
        return self.path

    def exists(self) -> bool:
        return self.effective_path.exists()

    def read_for_playwright(self) -> str | None:
        if not self.exists():
            return None
        data = self.effective_path.read_bytes()
        if self.encryption_key:
            data = Fernet(self.encryption_key.encode("utf-8")).decrypt(data)
        temp_path = self.path
        temp_path.write_bytes(data)
        return str(temp_path)

    def save_from_playwright_file(self, source_path: Path) -> None:
        self.effective_path.parent.mkdir(parents=True, exist_ok=True)
        data = source_path.read_bytes()
        if self.encryption_key:
            data = Fernet(self.encryption_key.encode("utf-8")).encrypt(data)
        self.effective_path.write_bytes(data)


class DocumentStorage:
    def __init__(self, download_dir: Path):
        self.download_dir = download_dir

    def target_path(self, access_key: str, suffix: str) -> Path:
        year = access_key[4:8]
        month = access_key[2:4]
        day = access_key[0:2]
        target_dir = self.download_dir / "received" / year / month / day
        target_dir.mkdir(parents=True, exist_ok=True)
        return target_dir / f"{access_key}.{suffix}"

    def save(self, access_key: str, suffix: str, content: bytes, content_type: str | None = None) -> Path:
        path = self.target_path(access_key, suffix)
        path.write_bytes(content)
        metadata = {
            "access_key": access_key,
            "format": suffix,
            "content_type": content_type,
            "path": str(path),
            "saved_at": datetime.utcnow().isoformat(timespec="seconds") + "Z",
        }
        path.with_suffix(path.suffix + ".json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        return path
