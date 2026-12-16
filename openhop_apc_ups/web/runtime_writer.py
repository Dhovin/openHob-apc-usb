"""Atomic writer for OPENHOP_PLUGIN_DATA / runtime.json."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
import time
from pathlib import Path
from typing import Any

from ..config import Settings
from ..ups.base import UPSData
from ..ups.installer import is_apcupsd_installed
from ..ups.monitor import UpsMonitor
from ..ups.nis_client import ApcNisClient

logger = logging.getLogger(__name__)


class RuntimeWriter:
    """Publishes live UPS metrics to runtime.json for openHop web dashboard."""

    def __init__(self, data_dir: Path | None = None) -> None:
        if data_dir is None:
            data_env = os.environ.get("OPENHOP_PLUGIN_DATA")
            data_dir = Path(data_env) if data_env else Path.cwd()
        self.data_dir = data_dir
        self.runtime_file = self.data_dir / "runtime.json"
        self._processed_cmd_ids: set[str] = set()
        self._processed_cmd_order: list[str] = []
        self._cmd_results: list[dict[str, Any]] = []

    def write_runtime(
        self,
        monitor: UpsMonitor,
        mesh_connected: bool,
        settings: Settings,
        mesh_info: dict[str, Any] | None = None,
    ) -> None:
        """Atomically dump state into runtime.json."""
        current = monitor.current_data
        ups_dict = current.to_dict() if current is not None else None

        is_nis = isinstance(monitor.driver, ApcNisClient) and bool(
            getattr(monitor.driver, "_connected", True)
        )

        live_port = (
            int(mesh_info["port"])
            if isinstance(mesh_info, dict) and mesh_info.get("port")
            else settings.meshcore_port
        )
        live_name = mesh_info.get("node_name") if isinstance(mesh_info, dict) else None
        live_pubkey = mesh_info.get("public_key") if isinstance(mesh_info, dict) else None

        payload: dict[str, Any] = {
            "plugin_id": "openhop.apcups",
            "updated_at": time.time(),
            "meshcore": {
                "enabled": settings.meshcore_enabled,
                "connected": mesh_connected,
                "host": settings.meshcore_host,
                "port": live_port,
                "node_name": live_name,
                "public_key": live_pubkey,
                "channel_idx": settings.meshcore_channel_idx,
                "direct_recipient_pubkey": settings.direct_recipient_pubkey,
                "direct_recipient_name": settings.direct_recipient_name,
                "direct_recipients": [r.to_dict() for r in settings.direct_recipients],
            },
            "apcupsd": {
                "installed": is_apcupsd_installed(),
                "nis_connected": is_nis,
                "command": "sudo apt update && sudo apt install -y apcupsd && sudo sed -i 's/ISCONFIGURED=no/ISCONFIGURED=yes/' /etc/default/apcupsd && sudo systemctl restart apcupsd",
            },
            "ups": ups_dict,
            "events": monitor.recent_events,
            "history": monitor.history,
            "cmd_results": list(self._cmd_results),
        }

        try:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            # 1. Write runtime.json atomically
            temp_path = self.data_dir / f".runtime.{os.getpid()}.tmp"
            temp_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            temp_path.replace(self.runtime_file)

            # 2. Publish _runtime into config.json (matches openHop Prometheus / settings standard)
            config_path = self.data_dir / "config.json"
            raw_cfg: dict[str, Any] = {}
            can_update_cfg = True
            if config_path.is_file():
                try:
                    loaded = json.loads(config_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        raw_cfg = loaded
                    else:
                        can_update_cfg = False
                except (OSError, ValueError):
                    can_update_cfg = False
            if can_update_cfg:
                raw_cfg["_runtime"] = payload
                tmp_cfg = self.data_dir / f".config.{os.getpid()}.tmp"
                tmp_cfg.write_text(json.dumps(raw_cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
                tmp_cfg.replace(config_path)
        except Exception as exc:
            logger.debug("Failed to write runtime / config snapshot: %s", exc)

    def _record_processed_cmd(self, cmd_id: str) -> None:
        self._processed_cmd_ids.add(cmd_id)
        self._processed_cmd_order.append(cmd_id)
        if len(self._processed_cmd_order) > 100:
            oldest = self._processed_cmd_order.pop(0)
            self._processed_cmd_ids.discard(oldest)

    async def process_pending_commands(self, command_handler: Any) -> bool:
        """Read, scrub, and execute idempotent UI commands from config.json."""
        config_path = self.data_dir / "config.json"
        if not config_path.is_file():
            return False

        try:
            raw_cfg = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False

        if not isinstance(raw_cfg, dict):
            return False

        pending = raw_cfg.get("pending_commands")
        if not isinstance(pending, list) or len(pending) == 0:
            return False

        # Scrub pending_commands immediately so restarts never replay commands
        raw_cfg.pop("pending_commands", None)
        try:
            tmp_cfg = self.data_dir / f".config.{os.getpid()}.tmp"
            tmp_cfg.write_text(json.dumps(raw_cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            tmp_cfg.replace(config_path)
        except OSError as exc:
            logger.debug("Failed to scrub pending_commands from %s: %s", config_path, exc)

        handled = False
        for entry in pending:
            if not isinstance(entry, dict):
                continue
            cmd_id = str(entry.get("id") or "").strip()
            cmd_type = str(entry.get("type") or "").strip()
            if not cmd_id or not cmd_type:
                continue
            if cmd_id in self._processed_cmd_ids:
                continue

            self._record_processed_cmd(cmd_id)
            handled = True

            ok = False
            message = f"Unknown command '{cmd_type}'"
            try:
                if cmd_type == "send_zero_hop_advert" and command_handler is not None and hasattr(command_handler, "send_zero_hop_advert"):
                    ok, message = await command_handler.send_zero_hop_advert()
            except Exception as exc:
                ok = False
                message = f"Command failed: {exc}"
                logger.warning("Command '%s' (%s) raised exception: %s", cmd_type, cmd_id, exc)

            self._cmd_results.append({
                "id": cmd_id,
                "type": cmd_type,
                "ok": bool(ok),
                "message": message,
                "timestamp": time.time(),
            })
            if len(self._cmd_results) > 20:
                self._cmd_results = self._cmd_results[-20:]

        return handled

    async def run(
        self,
        monitor: UpsMonitor,
        mesh_connected_fn: Any,
        settings: Settings,
        stop_event: Any,
        interval: float = 3.0,
        command_handler: Any = None,
        command_poll_interval: float = 0.5,
        mesh_info_fn: Any = None,
    ) -> None:
        """Periodic background writer and command mailbox polling loop."""
        sleep_step = min(interval, command_poll_interval) if command_handler is not None else interval
        last_write = 0.0

        while not stop_event.is_set():
            handled = False
            if command_handler is not None:
                handled = await self.process_pending_commands(command_handler)

            now = time.monotonic()
            if handled or last_write == 0.0 or (now - last_write >= interval):
                connected = mesh_connected_fn() if callable(mesh_connected_fn) else bool(mesh_connected_fn)
                mesh_info = mesh_info_fn() if callable(mesh_info_fn) else mesh_info_fn
                self.write_runtime(monitor, connected, settings, mesh_info=mesh_info)
                last_write = now

            try:
                await asyncio.wait_for(stop_event.wait(), timeout=sleep_step)
            except asyncio.TimeoutError:
                pass
