# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

import sys
from pathlib import Path

BASE_DIR = Path(__file__).parent.parent.parent.parent
sys.path.insert(0, str(BASE_DIR))

import hashlib
import io
import logging
import threading
import time
from typing import BinaryIO, Optional

from src.common.config import get_settings

logger = logging.getLogger(__name__)

try:
    from minio import Minio
    from minio.error import S3Error

    MINIO_AVAILABLE = True
except ImportError:
    MINIO_AVAILABLE = False

    class S3Error(Exception):  # type: ignore[no-redef]
        pass


settings = get_settings()

_RECONNECT_COOLDOWN_SECONDS = 5.0


class MinIOStorage:
    """MinIO S3 兼容文件存储客户端（支持启动后懒重连自愈与流式读取）。"""

    _instance: Optional["MinIOStorage"] = None
    _init_lock = threading.Lock()
    _client = None
    _bucket_name: str | None = None
    _last_init_attempt: float = 0.0

    def __new__(cls):
        if cls._instance is None:
            with cls._init_lock:
                if cls._instance is None:
                    inst = super().__new__(cls)
                    inst._client = None
                    inst._bucket_name = None
                    inst._last_init_attempt = 0.0
                    inst._initialize()
                    cls._instance = inst
        return cls._instance

    def _initialize(self) -> None:
        if not MINIO_AVAILABLE:
            self._client = None
            return
        self._last_init_attempt = time.monotonic()
        try:
            client = Minio(
                settings.MINIO_ENDPOINT,
                access_key=settings.MINIO_ACCESS_KEY,
                secret_key=settings.MINIO_SECRET_KEY,
                secure=settings.MINIO_SECURE,
            )
            bucket_name = settings.MINIO_BUCKET_NAME

            if not client.bucket_exists(bucket_name):
                client.make_bucket(bucket_name)
                logger.info("MinIO: 创建 Bucket '%s'", bucket_name)

            self._client = client
            self._bucket_name = bucket_name
            logger.info("MinIO 存储客户端初始化成功")
        except Exception as e:
            logger.warning("MinIO 初始化失败(将按需重连): %s", e)
            self._client = None

    def _ensure_client(self):
        """若启动时 MinIO 尚未就绪，按退避间隔懒重连自愈。"""
        if self._client is not None:
            return self._client
        now = time.monotonic()
        if now - self._last_init_attempt < _RECONNECT_COOLDOWN_SECONDS:
            return None
        with self._init_lock:
            if self._client is not None:
                return self._client
            if time.monotonic() - self._last_init_attempt < _RECONNECT_COOLDOWN_SECONDS:
                return None
            self._initialize()
            return self._client

    def is_ready(self) -> bool:
        return self._ensure_client() is not None

    def upload_file(
        self,
        object_name: str,
        file_data: bytes | BinaryIO,
        content_type: str = "application/octet-stream",
    ) -> bool:
        client = self._ensure_client()
        if not client:
            return False

        try:
            if isinstance(file_data, bytes):
                stream: BinaryIO = io.BytesIO(file_data)
                file_len = len(file_data)
            else:
                file_data.seek(0, 2)
                file_len = file_data.tell()
                file_data.seek(0)
                stream = file_data

            client.put_object(
                bucket_name=self._bucket_name,
                object_name=object_name,
                data=stream,
                length=file_len,
                content_type=content_type,
            )
            return True
        except Exception as e:
            logger.warning("MinIO 上传失败: %s", e)
            return False

    def get_presigned_url(
        self,
        object_name: str,
        expires: int = 3600 * 24,
        filename: str | None = None,
    ) -> str | None:
        """生成面向用户的下载链接（BFF 签名代理，非 MinIO 内网预签名）。"""
        from src.infrastructure.storage.download_urls import build_object_download_url

        name = filename or (object_name.rsplit("/", 1)[-1] if object_name else None)
        return build_object_download_url(object_name, filename=name, expires=expires)

    def get_internal_presigned_url(self, object_name: str, expires: int = 3600 * 24) -> str | None:
        """MinIO 原生预签名（仅内网/调试）。"""
        client = self._ensure_client()
        if not client:
            return None

        try:
            from datetime import timedelta

            url = client.presigned_get_object(
                bucket_name=self._bucket_name,
                object_name=object_name,
                expires=timedelta(seconds=expires),
            )
            return str(url)
        except Exception as e:
            logger.warning("MinIO 生成预签名URL失败: %s", e)
            return None

    def open_object_stream(self, object_name: str):
        """以流模式打开对象；调用方必须在 finally 中执行 close() 和 release_conn()。"""
        client = self._ensure_client()
        if not client:
            return None
        try:
            return client.get_object(self._bucket_name, object_name)
        except S3Error:
            return None
        except Exception as e:
            logger.warning("MinIO 打开对象流失败 (%s): %s", object_name, e)
            return None

    def download_file(self, object_name: str) -> bytes | None:
        response = self.open_object_stream(object_name)
        if response is None:
            return None
        try:
            return response.read()
        except Exception as e:
            logger.warning("MinIO 读取对象失败 (%s): %s", object_name, e)
            return None
        finally:
            response.close()
            response.release_conn()

    def sha256_object(
        self,
        object_name: str,
        *,
        chunk_size: int = 1024 * 1024,
    ) -> dict[str, int | str] | None:
        """Stream an object once and return its byte size and SHA-256."""
        if chunk_size < 1:
            raise ValueError("chunk_size must be positive")
        response = self.open_object_stream(object_name)
        if response is None:
            return None
        digest = hashlib.sha256()
        size = 0
        try:
            while True:
                chunk = response.read(chunk_size)
                if not chunk:
                    break
                digest.update(chunk)
                size += len(chunk)
            return {"sha256": digest.hexdigest(), "size": size}
        except Exception as e:
            logger.warning("MinIO 计算 SHA-256 失败 (%s): %s", object_name, e)
            return None
        finally:
            response.close()
            response.release_conn()

    def download_to_file(self, object_name: str, destination: str | Path) -> bool:
        """Stream an object to disk without holding a large patrol archive in memory."""
        client = self._ensure_client()
        if not client:
            return False
        try:
            path = Path(destination)
            path.parent.mkdir(parents=True, exist_ok=True)
            client.fget_object(self._bucket_name, object_name, str(path))
            return True
        except Exception as exc:
            logger.warning("MinIO download failed: %s", exc)
            return False

    def presigned_put_url(self, object_name: str, expires: int = 3600) -> str | None:
        client = self._ensure_client()
        if not client:
            return None
        try:
            from datetime import timedelta

            url = client.presigned_put_object(
                bucket_name=self._bucket_name,
                object_name=object_name,
                expires=timedelta(seconds=expires),
            )
            return str(url)
        except Exception as e:
            logger.warning("MinIO 生成上传预签名URL失败: %s", e)
            return None

    def presigned_download_url(
        self,
        object_name: str,
        expires: int = 300,
        filename: str | None = None,
        *,
        disposition: str = "attachment",
        content_type: str | None = None,
    ) -> str | None:
        """Short-lived GET for files too large to pass through an API response."""
        client = self._ensure_client()
        if not client:
            return None
        try:
            from datetime import timedelta
            from urllib.parse import quote

            headers: dict[str, str] = {}
            if filename:
                safe_disp = "inline" if disposition == "inline" else "attachment"
                headers["response-content-disposition"] = (
                    f"{safe_disp}; filename*=UTF-8''{quote(filename)}"
                )
            if content_type:
                headers["response-content-type"] = content_type
            url = client.presigned_get_object(
                bucket_name=self._bucket_name,
                object_name=object_name,
                expires=timedelta(seconds=expires),
                response_headers=headers or None,
            )
            return str(url)
        except Exception as e:
            logger.warning("MinIO 生成下载预签名URL失败: %s", e)
            return None

    def delete_object(self, object_name: str) -> bool:
        client = self._ensure_client()
        if not client:
            return False
        try:
            client.remove_object(self._bucket_name, object_name)
            return True
        except Exception as e:
            logger.warning("MinIO 删除对象失败 (%s): %s", object_name, e)
            return False

    def list_object_keys(self, prefix: str, *, recursive: bool = True) -> list[str]:
        client = self._ensure_client()
        if not client:
            return []
        try:
            objects = client.list_objects(
                self._bucket_name,
                prefix=prefix.rstrip("/") + "/" if prefix else "",
                recursive=recursive,
            )
            return [obj.object_name for obj in objects if obj.object_name]
        except Exception as e:
            logger.warning("MinIO 列举对象失败: %s", e)
            return []

    def delete_objects_by_prefix(self, prefix: str) -> int:
        keys = self.list_object_keys(prefix, recursive=True)
        deleted = 0
        for key in keys:
            if self.delete_object(key):
                deleted += 1
        return deleted

    def stat_object(self, object_name: str) -> dict | None:
        client = self._ensure_client()
        if not client:
            return None
        try:
            stat = client.stat_object(self._bucket_name, object_name)
            return {
                "size": stat.size,
                "etag": stat.etag,
                "content_type": stat.content_type,
            }
        except S3Error:
            return None
        except Exception as e:
            logger.warning("MinIO stat_object 失败 (%s): %s", object_name, e)
            return None

    def copy_object(self, source_key: str, dest_key: str) -> bool:
        client = self._ensure_client()
        if not client:
            return False
        try:
            from minio.commonconfig import CopySource

            client.copy_object(
                self._bucket_name,
                dest_key,
                CopySource(self._bucket_name, source_key),
            )
            return True
        except Exception as e:
            logger.warning("MinIO 复制对象失败: %s -> %s: %s", source_key, dest_key, e)
            return False

    @property
    def bucket_name(self) -> str | None:
        return self._bucket_name


def get_minio_storage() -> MinIOStorage:
    return MinIOStorage()


try:
    minio_storage = get_minio_storage()
except Exception:
    pass
