"""Tests for MeshHandler encrypted direct message alerting."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest

from openhop_apc_ups.config import Settings
from openhop_apc_ups.mesh.handler import MeshHandler
from openhop_apc_ups.ups.base import UPSData, UPSStatus
from openhop_apc_ups.ups.monitor import (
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


@pytest.mark.asyncio
async def test_mesh_handler_direct_alert_when_recipient_configured():
    settings = Settings.from_dict({
        "direct_recipient_pubkey": "7e554f70a1b2",
        "direct_recipient_name": "Dhovin-Phone",
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.send_direct_text = AsyncMock(return_value=True)
    mesh_client.send_channel_text = AsyncMock()

    handler = MeshHandler(settings, monitor, mesh_client)

    test_data = UPSData(
        model="Back-UPS ES 600M1",
        status="ONBATT",
        status_enum=UPSStatus.ON_BATTERY,
        battery_charge_pct=85.0,
        time_left_minutes=350.0,
        line_voltage=0.0,
        output_voltage=120.0,
        load_pct=0.0,
        battery_voltage=12.5,
        internal_temp_c=None,
        line_freq_hz=None,
        last_transfer_reason="Power failure",
        serial_number="4B2116P11398",
        firmware="928.a8",
        timestamp=1000.0,
        driver_type="nis",
    )

    # Trigger event
    handler.on_ups_event(EVENT_POWER_LOST, test_data)

    # Allow async task to run
    await asyncio.sleep(0.01)

    # send_direct_text should be called with recipient prefix
    expected_prefix = bytes.fromhex("7e554f70a1b2")
    mesh_client.send_direct_text.assert_called_once()
    call_args = mesh_client.send_direct_text.call_args[0]
    assert call_args[0] == expected_prefix
    assert "AC Power Lost" in call_args[1]

    # send_channel_text must NOT be called (no public channel broadcasts)
    mesh_client.send_channel_text.assert_not_called()


@pytest.mark.asyncio
async def test_mesh_handler_skips_when_no_recipient_configured():
    settings = Settings.from_dict({
        "direct_recipient_pubkey": None,
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.send_direct_text = AsyncMock()
    mesh_client.send_channel_text = AsyncMock()

    handler = MeshHandler(settings, monitor, mesh_client)

    test_data = UPSData(
        model="Back-UPS ES 600M1",
        status="ONLINE",
        status_enum=UPSStatus.ONLINE,
        battery_charge_pct=100.0,
        time_left_minutes=500.0,
        line_voltage=122.0,
        output_voltage=120.0,
        load_pct=0.0,
        battery_voltage=13.3,
        internal_temp_c=None,
        line_freq_hz=None,
        last_transfer_reason="None",
        serial_number="4B2116P11398",
        firmware="928.a8",
        timestamp=1000.0,
        driver_type="nis",
    )

    handler.on_ups_event(EVENT_POWER_RESTORED, test_data)
    await asyncio.sleep(0.01)

    # Neither direct text nor channel text should be called
    mesh_client.send_direct_text.assert_not_called()
    mesh_client.send_channel_text.assert_not_called()


@pytest.mark.asyncio
async def test_send_test_direct_alert():
    settings = Settings.from_dict({
        "direct_recipient_pubkey": "7e554f70a1b2",
        "direct_recipient_name": "Dhovin-Phone",
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.send_direct_text = AsyncMock(return_value=True)

    handler = MeshHandler(settings, monitor, mesh_client)
    ok, msg = await handler.send_test_direct_alert()

    assert ok is True
    assert "Dhovin-Phone" in msg
    mesh_client.send_direct_text.assert_called_once()


@pytest.mark.asyncio
async def test_mesh_handler_targeted_events():
    settings = Settings.from_dict({
        "direct_recipient_pubkey": "7e554f70a1b2",
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.send_direct_text = AsyncMock(return_value=True)

    handler = MeshHandler(settings, monitor, mesh_client)

    test_data = UPSData(
        model="Back-UPS ES 600M1",
        status="ONLINE",
        status_enum=UPSStatus.ONLINE,
        battery_charge_pct=85.0,
        time_left_minutes=350.0,
        line_voltage=120.0,
        output_voltage=120.0,
        load_pct=105.0,
        battery_voltage=12.5,
        internal_temp_c=None,
        line_freq_hz=None,
        last_transfer_reason="None",
        serial_number="4B2116P11398",
        firmware="928.a8",
        timestamp=1000.0,
        driver_type="nis",
    )

    # 1. EVENT_OUTAGE_UPDATE
    handler.on_ups_event(EVENT_OUTAGE_UPDATE, test_data, "Outage ongoing (10m on battery). Battery: 85%")
    await asyncio.sleep(0.01)
    call_msg = mesh_client.send_direct_text.call_args[0][1]
    assert "[UPS UPDATE]" in call_msg
    assert "10m on battery" in call_msg

    # 2. EVENT_OVERLOAD
    mesh_client.send_direct_text.reset_mock()
    handler.on_ups_event(EVENT_OVERLOAD, test_data)
    await asyncio.sleep(0.01)
    call_msg = mesh_client.send_direct_text.call_args[0][1]
    assert "[UPS CRITICAL] Overload Detected!" in call_msg

    # 3. EVENT_REPLACE_BATTERY
    mesh_client.send_direct_text.reset_mock()
    handler.on_ups_event(EVENT_REPLACE_BATTERY, test_data)
    await asyncio.sleep(0.01)
    call_msg = mesh_client.send_direct_text.call_args[0][1]
    assert "[UPS ALERT] Battery Replacement Needed" in call_msg

    # 4. EVENT_COMM_LOST
    mesh_client.send_direct_text.reset_mock()
    handler.on_ups_event(EVENT_COMM_LOST, test_data)
    await asyncio.sleep(0.01)
    call_msg = mesh_client.send_direct_text.call_args[0][1]
    assert "[UPS WARNING] Communication Lost with UPS!" in call_msg


@pytest.mark.asyncio
async def test_beacon_loop_silent_when_interval_zero():
    settings = Settings.from_dict({
        "direct_recipient_pubkey": "7e554f70a1b2",
        "telemetry_beacon_interval_seconds": 0,
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.send_direct_text = AsyncMock()

    handler = MeshHandler(settings, monitor, mesh_client)
    stop_event = asyncio.Event()

    # run_beacon_loop should return immediately
    await handler.run_beacon_loop(stop_event)
    mesh_client.send_direct_text.assert_not_called()


@pytest.mark.asyncio
async def test_mesh_handler_multi_recipient_alert_and_resilience():
    settings = Settings.from_dict({
        "direct_recipients": [
            {"pubkey": "7e554f70a1b2c3d4", "name": "Alice"},
            {"pubkey": "aabbccddeeff1122", "name": "Bob"},
            {"pubkey": "1122334455667788", "name": "Carol"},
        ],
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    mesh_client = MagicMock()
    mesh_client.connected = True
    # First recipient fails, second raises, third succeeds -> all attempted
    mesh_client.send_direct_text = AsyncMock(side_effect=[False, RuntimeError("tx timeout"), True])
    mesh_client.send_channel_text = AsyncMock()

    handler = MeshHandler(settings, monitor, mesh_client)
    test_data = UPSData(
        model="Back-UPS ES 600M1",
        status="ONBATT",
        status_enum=UPSStatus.ON_BATTERY,
        battery_charge_pct=80.0,
        time_left_minutes=300.0,
        line_voltage=0.0,
        output_voltage=120.0,
        load_pct=12.0,
        battery_voltage=12.4,
        internal_temp_c=None,
        line_freq_hz=None,
        last_transfer_reason="Power failure",
        serial_number="4B2116P11398",
        firmware="928.a8",
        timestamp=1000.0,
        driver_type="nis",
    )

    handler.on_ups_event(EVENT_POWER_LOST, test_data)
    await asyncio.sleep(0.02)

    assert mesh_client.send_direct_text.call_count == 3
    sent_prefixes = [c.args[0] for c in mesh_client.send_direct_text.call_args_list]
    assert sent_prefixes == [
        bytes.fromhex("7e554f70a1b2"),
        bytes.fromhex("aabbccddeeff"),
        bytes.fromhex("112233445566"),
    ]
    mesh_client.send_channel_text.assert_not_called()


@pytest.mark.asyncio
async def test_send_test_direct_alert_multi_recipient():
    settings = Settings.from_dict({
        "direct_recipients": [
            {"pubkey": "7e554f70a1b2", "name": "Alice"},
            {"pubkey": "aabbccddeeff", "name": "Bob"},
        ],
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.send_direct_text = AsyncMock(return_value=True)

    handler = MeshHandler(settings, monitor, mesh_client)
    ok, msg = await handler.send_test_direct_alert()
    assert ok is True
    assert "Alice" in msg and "Bob" in msg
    assert mesh_client.send_direct_text.call_count == 2

    # Partial failure
    mesh_client.send_direct_text = AsyncMock(side_effect=[True, False])
    ok_partial, msg_partial = await handler.send_test_direct_alert()
    assert ok_partial is True
    assert "Alice" in msg_partial and "failed for Bob" in msg_partial

    # Empty recipients
    empty_handler = MeshHandler(Settings.from_dict({"meshcore_enabled": True}), monitor, mesh_client)
    ok_empty, msg_empty = await empty_handler.send_test_direct_alert()
    assert ok_empty is False
    assert "No recipients" in msg_empty


@pytest.mark.asyncio
async def test_beacon_loop_sends_to_all_recipients():
    settings = Settings.from_dict({
        "direct_recipients": [
            {"pubkey": "7e554f70a1b2", "name": "Alice"},
            {"pubkey": "aabbccddeeff", "name": "Bob"},
        ],
        "telemetry_beacon_interval_seconds": 1,
        "explicit_hourly_beacon": True,
        "meshcore_enabled": True,
    })
    monitor = UpsMonitor(settings)
    monitor._current_data = UPSData(
        model="Back-UPS ES 600M1",
        status="ONLINE",
        status_enum=UPSStatus.ONLINE,
        battery_charge_pct=100.0,
        time_left_minutes=500.0,
        line_voltage=120.0,
        output_voltage=120.0,
        load_pct=10.0,
        battery_voltage=13.5,
        internal_temp_c=None,
        line_freq_hz=None,
        last_transfer_reason="None",
        serial_number="4B2116P11398",
        firmware="928.a8",
        timestamp=1000.0,
        driver_type="nis",
    )
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.send_direct_text = AsyncMock(return_value=True)

    handler = MeshHandler(settings, monitor, mesh_client)
    stop_event = asyncio.Event()
    task = asyncio.create_task(handler.run_beacon_loop(stop_event))
    await asyncio.sleep(1.1)
    stop_event.set()
    await task

    assert mesh_client.send_direct_text.call_count >= 2
    sent_prefixes = [c.args[0] for c in mesh_client.send_direct_text.call_args_list[:2]]
    assert sent_prefixes == [bytes.fromhex("7e554f70a1b2"), bytes.fromhex("aabbccddeeff")]


@pytest.mark.asyncio
async def test_mesh_client_send_self_advert():
    from openhop_apc_ups.mesh.client import MeshCoreClient
    from openhop_apc_ups.mesh.constants import (
        ADVERT_TYPE_FLOOD,
        CMD_SEND_SELF_ADVERT,
        RESP_CODE_ERR,
        RESP_CODE_OK,
    )

    client = MeshCoreClient()
    # Disconnected -> False without sending
    assert await client.send_self_advert(flood=False) is False

    # Connected -> sends canonical 1-byte zero-hop [0x07] and handles RESP_CODE_OK
    client._connected.set()
    client._send_command_expect = AsyncMock(return_value=bytes([RESP_CODE_OK]))
    assert await client.send_self_advert(flood=False) is True
    payload_zero = client._send_command_expect.call_args[0][0]
    assert payload_zero == bytes([CMD_SEND_SELF_ADVERT])

    # Flood -> sends [0x07, 0x01]
    assert await client.send_self_advert(flood=True) is True
    payload_flood = client._send_command_expect.call_args[0][0]
    assert payload_flood == bytes([CMD_SEND_SELF_ADVERT, ADVERT_TYPE_FLOOD])

    # Error response -> False
    client._send_command_expect = AsyncMock(return_value=bytes([RESP_CODE_ERR]))
    assert await client.send_self_advert(flood=False) is False


@pytest.mark.asyncio
async def test_mesh_client_drains_stale_frames_and_parses_self_info_and_stats():
    import struct
    from openhop_apc_ups.mesh.client import MeshCoreClient
    from openhop_apc_ups.mesh.constants import (
        CMD_GET_STATS,
        RESP_CODE_ERR,
        RESP_CODE_OK,
        RESP_CODE_SELF_INFO,
        RESP_CODE_STATS,
        STATS_TYPE_PACKETS,
    )

    client = MeshCoreClient(port=5051)
    assert client.active_port == 5051

    # 1. Stale frames in _response_queue are drained before sending command
    await client._response_queue.put(bytes([RESP_CODE_OK]))
    client._send_command = AsyncMock()

    async def _push_real_reply(payload: bytes) -> None:
        await client._response_queue.put(bytes([RESP_CODE_ERR, 0x01]))

    client._send_command.side_effect = _push_real_reply
    reply = await client._send_command_expect(
        bytes([CMD_GET_STATS, STATS_TYPE_PACKETS]),
        expected_codes={RESP_CODE_OK, RESP_CODE_ERR},
        command_label="test",
    )
    assert reply == bytes([RESP_CODE_ERR, 0x01])

    # 2. _parse_self_info extracts 32-byte public_key and node_name
    pubkey_bytes = bytes.fromhex("ab" * 32)
    self_info = (
        bytes([RESP_CODE_SELF_INFO, 1, 20, 22])
        + pubkey_bytes
        + b"\x00" * (58 - 36)
        + b"UPS-Companion"
    )
    client._parse_self_info(self_info)
    assert client.public_key == "ab" * 32
    assert client.node_name == "UPS-Companion"

    # 3. get_packet_stats parses <IIIIIII counters and returns None on error
    client._connected.set()
    stats_frame = bytes([RESP_CODE_STATS, STATS_TYPE_PACKETS]) + struct.pack(
        "<IIIIIII", 10, 20, 3, 7, 5, 4, 1
    )
    client._send_command_expect = AsyncMock(return_value=stats_frame)
    stats = await client.get_packet_stats()
    assert stats == {
        "recv": 10,
        "sent": 20,
        "flood_tx": 3,
        "direct_tx": 7,
        "flood_rx": 5,
        "direct_rx": 4,
        "recv_errors": 1,
    }

    client._send_command_expect = AsyncMock(return_value=bytes([RESP_CODE_ERR]))
    assert await client.get_packet_stats() is None


@pytest.mark.asyncio
async def test_mesh_handler_send_zero_hop_advert():
    monitor = UpsMonitor(Settings.from_dict({"meshcore_enabled": True}))
    mesh_client = MagicMock()
    mesh_client.connected = True
    mesh_client.active_port = 5050
    mesh_client.node_name = "UPS-Node"
    mesh_client.public_key = "7e554f70a1b2c3d4" + "00" * 24
    mesh_client.send_self_advert = AsyncMock(return_value=True)

    # 1. Verified direct_tx increment
    mesh_client.get_packet_stats = AsyncMock(
        side_effect=[{"direct_tx": 4}, {"direct_tx": 5}]
    )
    handler = MeshHandler(Settings.from_dict({"meshcore_enabled": True}), monitor, mesh_client)
    ok, msg = await handler.send_zero_hop_advert()
    assert ok is True
    assert "Zero-hop advert transmitted from UPS-Node" in msg
    assert "direct TX #5" in msg
    mesh_client.send_self_advert.assert_awaited_once_with(flood=False)

    # 2. OK without direct_tx increment -> False with warning
    mesh_client.get_packet_stats = AsyncMock(
        side_effect=[{"direct_tx": 5}, {"direct_tx": 5}]
    )
    ok_stalled, msg_stalled = await handler.send_zero_hop_advert()
    assert ok_stalled is False
    assert "did not increase" in msg_stalled

    # 3. Fallback when stats unavailable
    mesh_client.get_packet_stats = AsyncMock(return_value=None)
    ok_nostats, msg_nostats = await handler.send_zero_hop_advert()
    assert ok_nostats is True
    assert "Zero-hop advert sent from UPS-Node" in msg_nostats

    # 4. Companion rejects
    mesh_client.send_self_advert = AsyncMock(return_value=False)
    ok_rej, msg_rej = await handler.send_zero_hop_advert()
    assert ok_rej is False
    assert "rejected" in msg_rej

    # 5. Disconnected
    mesh_client.connected = False
    ok_disc, msg_disc = await handler.send_zero_hop_advert()
    assert ok_disc is False
    assert "not connected" in msg_disc

    # 6. Disabled
    disabled_handler = MeshHandler(Settings.from_dict({"meshcore_enabled": False}), monitor, mesh_client)
    ok_dis, msg_dis = await disabled_handler.send_zero_hop_advert()
    assert ok_dis is False
    assert "disabled" in msg_dis
