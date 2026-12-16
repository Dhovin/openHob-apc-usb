"""MeshCore message handler, query responder, and alert dispatcher."""

from __future__ import annotations

import asyncio
import inspect
import logging
import time

from ..config import Settings
from ..ups.base import UPSData, UPSStatus
from ..ups.monitor import (
    EVENT_COMM_LOST,
    EVENT_COMM_RESTORED,
    EVENT_LOW_BATTERY,
    EVENT_OUTAGE_UPDATE,
    EVENT_OVERLOAD,
    EVENT_OVERLOAD_CLEARED,
    EVENT_POWER_LOST,
    EVENT_POWER_RESTORED,
    EVENT_REPLACE_BATTERY,
    UpsMonitor,
)
from .client import IncomingMessage, MeshCoreClient
from .text import clean_for_radio

logger = logging.getLogger(__name__)


class MeshHandler:
    """Dispatches UPS alerts and handles radio query commands."""

    def __init__(self, settings: Settings, monitor: UpsMonitor, mesh_client: MeshCoreClient) -> None:
        self.settings = settings
        self.monitor = monitor
        self.mesh_client = mesh_client
        self._last_beacon_time = time.time()

    async def on_incoming_message(self, msg: IncomingMessage) -> None:
        """Handle incoming MeshCore messages and answer UPS queries."""
        if not self.settings.respond_to_queries:
            return

        cleaned = clean_for_radio(msg.text).lower()
        matched = any(
            cleaned == trigger or cleaned.startswith(f"{trigger} ")
            for trigger in self.settings.query_trigger_words
        )

        if not matched:
            return

        current = self.monitor.current_data
        if current is None:
            reply = "[UPS] Status unavailable (monitoring initializing)"
        else:
            reply = current.format_mesh_summary()

        logger.info("Answering UPS radio query from %s: %s", msg.sender_prefix[:6].hex(), reply)

        if msg.is_direct:
            await self.mesh_client.send_direct_text(msg.sender_prefix, reply)
        elif msg.channel_idx is not None:
            await self.mesh_client.send_channel_text(msg.channel_idx, reply)
        else:
            await self.mesh_client.send_channel_text(self.settings.meshcore_channel_idx, reply)

    def _get_recipients(self) -> list[tuple[bytes, str]]:
        """Return deduplicated (6-byte prefix, display_name) pairs for all configured recipients."""
        recipients: list[tuple[bytes, str]] = []
        seen_prefixes: set[bytes] = set()

        for entry in self.settings.direct_recipients:
            try:
                raw_bytes = bytes.fromhex(entry.pubkey)
            except ValueError:
                continue
            if len(raw_bytes) < 6:
                continue
            prefix = raw_bytes[:6]
            if prefix in seen_prefixes:
                continue
            seen_prefixes.add(prefix)
            recipients.append((prefix, entry.name or prefix.hex()[:8]))

        if not recipients and self.settings.direct_recipient_pubkey:
            try:
                raw_bytes = bytes.fromhex(self.settings.direct_recipient_pubkey)
                if len(raw_bytes) >= 6:
                    prefix = raw_bytes[:6]
                    name = self.settings.direct_recipient_name or prefix.hex()[:8]
                    recipients.append((prefix, name))
            except ValueError:
                pass

        return recipients

    def _get_recipient_prefix(self) -> bytes | None:
        """Extract at least 6 bytes from the primary configured recipient public key hex."""
        recipients = self._get_recipients()
        return recipients[0][0] if recipients else None

    def on_ups_event(self, event_type: str, data: UPSData, message: str | None = None) -> None:
        """Schedule encrypted direct message alert for UPS state changes."""
        if not self.settings.meshcore_enabled or not self.mesh_client.connected:
            return

        recipients = self._get_recipients()
        if not recipients:
            logger.info("UPS event '%s' occurred, but no direct recipients are configured (alerts muted).", event_type)
            return

        text: str | None = None
        if event_type == EVENT_POWER_LOST and self.settings.alert_on_power_loss:
            text = (
                f"[UPS ALERT] AC Power Lost! Running on UPS battery "
                f"({data.battery_charge_pct:.0f}%, ~{data.time_left_minutes:.0f}m runtime)"
            )
        elif event_type == EVENT_OUTAGE_UPDATE and self.settings.alert_on_outage_update:
            text = f"[UPS UPDATE] {message}" if message else (
                f"[UPS UPDATE] Outage ongoing. Battery: {data.battery_charge_pct:.0f}%, "
                f"~{data.time_left_minutes:.0f}m runtime remaining"
            )
        elif event_type == EVENT_POWER_RESTORED and self.settings.alert_on_power_restore:
            text = f"[UPS NOTICE] {message}" if message else (
                f"[UPS NOTICE] AC Power Restored. Line: {data.line_voltage:.0f}V. "
                f"Battery: {data.battery_charge_pct:.0f}% (charging)"
            )
        elif event_type == EVENT_LOW_BATTERY and self.settings.alert_on_low_battery:
            text = (
                f"[UPS CRITICAL] Battery Low: {data.battery_charge_pct:.0f}% "
                f"(~{data.time_left_minutes:.0f}m remaining)! Node shutdown imminent"
            )
        elif event_type == EVENT_OVERLOAD and self.settings.alert_on_overload:
            text = f"[UPS CRITICAL] Overload Detected! UPS load: {data.load_pct:.0f}% exceeds capacity! Reduce load immediately."
        elif event_type == EVENT_OVERLOAD_CLEARED and self.settings.alert_on_overload:
            text = f"[UPS NOTICE] UPS Overload Cleared. Load: {data.load_pct:.0f}%."
        elif event_type == EVENT_REPLACE_BATTERY and self.settings.alert_on_replace_battery:
            text = "[UPS ALERT] Battery Replacement Needed: UPS reported bad battery or failed self-test (Replace Battery flag set)."
        elif event_type == EVENT_COMM_LOST and self.settings.alert_on_comm_lost:
            text = "[UPS WARNING] Communication Lost with UPS! Daemon cannot communicate with UPS hardware."
        elif event_type == EVENT_COMM_RESTORED and self.settings.alert_on_comm_lost:
            text = f"[UPS NOTICE] Communication Restored with UPS hardware ({data.model})."

        if text is not None:
            asyncio.create_task(self._send_direct_alert_all(recipients, text))

    async def _send_direct_alert(self, recipient_prefix: bytes, text: str) -> bool:
        try:
            success = await self.mesh_client.send_direct_text(recipient_prefix, text)
        except Exception as exc:
            logger.warning("Error dispatching encrypted direct alert to %s: %s", recipient_prefix.hex(), exc)
            return False

        if success:
            logger.info("Dispatched encrypted direct alert to %s: %s", recipient_prefix.hex(), text)
        else:
            logger.warning("Failed to dispatch encrypted direct alert to %s", recipient_prefix.hex())
        return bool(success)

    async def _send_direct_alert_all(
        self,
        recipients: list[tuple[bytes, str]],
        text: str,
    ) -> tuple[list[str], list[str]]:
        """Dispatch encrypted direct message sequentially to each configured recipient."""
        succeeded: list[str] = []
        failed: list[str] = []
        for prefix, name in recipients:
            if await self._send_direct_alert(prefix, text):
                succeeded.append(name)
            else:
                failed.append(name)
        return succeeded, failed

    async def send_test_direct_alert(self) -> tuple[bool, str]:
        """Dispatch a test encrypted direct message to all configured recipients."""
        if not self.settings.meshcore_enabled:
            return False, "MeshCore radio is disabled in settings"
        if not self.mesh_client.connected:
            return False, "MeshCore Companion server is not connected"

        recipients = self._get_recipients()
        if not recipients:
            return False, "No recipients configured. Please add a contact and click Save Recipients."

        succeeded: list[str] = []
        failed: list[str] = []
        for prefix, name in recipients:
            test_msg = f"[UPS TEST] Encrypted alert test from openHop APC UPS Monitor to {name}. Power monitoring is active."
            if await self._send_direct_alert(prefix, test_msg):
                logger.info("Sent test encrypted direct message to %s (%s)", name, prefix.hex())
                succeeded.append(name)
            else:
                failed.append(name)

        if succeeded and not failed:
            return True, f"Test alert successfully sent to {', '.join(succeeded)}"
        if succeeded and failed:
            return True, f"Test alert sent to {', '.join(succeeded)}; failed for {', '.join(failed)}"
        return False, f"Companion rejected direct message to {', '.join(failed)}"

    def _companion_identity_label(self) -> tuple[str, int]:
        raw_name = getattr(self.mesh_client, "node_name", None)
        node_name = raw_name if isinstance(raw_name, str) and raw_name else None
        raw_pk = getattr(self.mesh_client, "public_key", None)
        pubkey = raw_pk if isinstance(raw_pk, str) and raw_pk else None
        raw_port = getattr(self.mesh_client, "active_port", None)
        port = raw_port if isinstance(raw_port, int) and not isinstance(raw_port, bool) else self.settings.meshcore_port

        if node_name and pubkey:
            return f"{node_name} ({pubkey[:8]}...)", port
        if node_name:
            return node_name, port
        if pubkey:
            return f"{pubkey[:8]}...", port
        return "Companion", port

    async def _safe_packet_stats(self) -> dict[str, int] | None:
        get_stats_fn = getattr(self.mesh_client, "get_packet_stats", None)
        if not callable(get_stats_fn):
            return None
        try:
            res = get_stats_fn()
            if inspect.isawaitable(res):
                res = await res
            return res if isinstance(res, dict) else None
        except Exception:
            return None

    async def send_zero_hop_advert(self) -> tuple[bool, str]:
        """Broadcast a zero-hop self-advertisement via the MeshCore Companion server."""
        if not self.settings.meshcore_enabled:
            return False, "MeshCore radio is disabled in settings"
        if not self.mesh_client.connected:
            return False, "MeshCore Companion server is not connected"

        label, port = self._companion_identity_label()
        before = await self._safe_packet_stats()

        ok = await self.mesh_client.send_self_advert(flood=False)
        if not ok:
            return False, f"Companion {label} rejected zero-hop advert (port {port})"

        if isinstance(before, dict):
            after = await self._safe_packet_stats()
            if isinstance(after, dict):
                if after.get("direct_tx", 0) > before.get("direct_tx", 0):
                    return True, f"Zero-hop advert transmitted from {label} (port {port}, direct TX #{after['direct_tx']})"
                return (
                    False,
                    f"Companion {label} returned OK, but direct TX count did not increase (port {port}) — check repeater TX mode or companion port",
                )

        return True, f"Zero-hop advert sent from {label} (port {port})"

    async def run_beacon_loop(self, stop_event: asyncio.Event) -> None:
        """Periodic telemetry beacon loop sent only to configured direct recipients."""
        interval = self.settings.telemetry_beacon_interval_seconds
        if interval <= 0:
            logger.info("MeshCore periodic telemetry heartbeat beacon disabled (interval=0)")
            return

        recipients = self._get_recipients()
        if not recipients:
            logger.info("MeshCore direct beacon disabled (no recipients configured)")
            return

        logger.info(
            "MeshCore telemetry direct beacon enabled for %d recipient(s) (interval=%ss)",
            len(recipients),
            interval,
        )
        while not stop_event.is_set():
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=interval)
            except asyncio.TimeoutError:
                pass

            if stop_event.is_set():
                break

            if self.settings.meshcore_enabled and self.mesh_client.connected:
                data = self.monitor.current_data
                if data is not None and data.status_enum != UPSStatus.COMM_LOST:
                    beacon_text = f"[BEACON] {data.format_mesh_summary()}"
                    await self._send_direct_alert_all(recipients, beacon_text)
