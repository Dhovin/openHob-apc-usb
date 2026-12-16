import pytest
from openhop_apc_ups.config import ConfigError, Settings, load_settings


def test_default_settings():
    s = Settings()
    assert s.driver == "auto"
    assert s.poll_interval_seconds == 10
    assert s.nis_host == "127.0.0.1"
    assert s.nis_port == 3551
    assert s.meshcore_enabled is True
    assert s.meshcore_port == 5050
    assert s.meshcore_channel_idx == 0
    assert s.alert_on_power_loss is True
    assert s.alert_on_power_restore is True
    assert s.alert_on_low_battery is True
    assert s.alert_on_outage_update is True
    assert s.alert_on_overload is True
    assert s.alert_on_replace_battery is True
    assert s.alert_on_comm_lost is True
    assert s.low_battery_threshold_percent == 25.0
    assert s.outage_update_interval_seconds == 600
    assert s.telemetry_beacon_interval_seconds == 0


def test_custom_settings():
    data = {
        "driver": "nis",
        "poll_interval_seconds": 5,
        "nis_host": "192.168.1.50",
        "nis_port": 3551,
        "meshcore_channel_idx": 1,
        "low_battery_threshold_percent": 30.0,
        "query_trigger_words": ["!ups", "!power"],
    }
    s = Settings.from_dict(data)
    assert s.driver == "nis"
    assert s.poll_interval_seconds == 5
    assert s.nis_host == "192.168.1.50"
    assert s.meshcore_channel_idx == 1
    assert s.low_battery_threshold_percent == 30.0
    assert "!power" in s.query_trigger_words


def test_invalid_driver():
    with pytest.raises(ConfigError, match="Invalid driver"):
        Settings.from_dict({"driver": "invalid_driver"})


def test_invalid_port():
    with pytest.raises(ConfigError, match="Invalid nis_port"):
        Settings.from_dict({"nis_port": 70000})


def test_invalid_interval():
    with pytest.raises(ConfigError, match="poll_interval_seconds must be at least 1"):
        Settings.from_dict({"poll_interval_seconds": 0})

    with pytest.raises(ConfigError, match="outage_update_interval_seconds must be non-negative"):
        Settings.from_dict({"outage_update_interval_seconds": -5})


def test_direct_recipient_settings():
    # 'p' is not valid hex -> raises ConfigError
    with pytest.raises(ConfigError, match="must be valid hex"):
        Settings.from_dict({"direct_recipient_pubkey": "4b2116p11398"})

    # Valid hex
    valid_s = Settings.from_dict({
        "direct_recipient_pubkey": "4b2116fa9812",
        "direct_recipient_name": "Operator Node",
    })
    assert valid_s.direct_recipient_pubkey == "4b2116fa9812"
    assert valid_s.direct_recipient_name == "Operator Node"

    # Hex too short (< 12 chars / 6 bytes)
    with pytest.raises(ConfigError, match="at least 6 bytes"):
        Settings.from_dict({"direct_recipient_pubkey": "4b2116"})


def test_multiple_direct_recipients_and_dedup():
    s = Settings.from_dict({
        "direct_recipients": [
            {"pubkey": "7E554F70A1B2", "name": "Alice"},
            {"public_key": "aabbccddeeff1122", "name": "Bob"},
            # Duplicate 6-byte prefix with longer key should update existing entry
            {"pubkey": "7e554f70a1b2c3d4e5f6", "name": "Alice Longer"},
            # Bare hex string entry
            "1122334455667788",
        ]
    })
    assert len(s.direct_recipients) == 3
    assert s.direct_recipients[0].pubkey == "7e554f70a1b2c3d4e5f6"
    assert s.direct_recipients[0].name == "Alice"
    assert s.direct_recipients[1].pubkey == "aabbccddeeff1122"
    assert s.direct_recipients[1].name == "Bob"
    assert s.direct_recipients[2].pubkey == "1122334455667788"
    assert s.direct_recipients[2].name is None
    # Legacy primary fields mirror the first recipient
    assert s.direct_recipient_pubkey == "7e554f70a1b2c3d4e5f6"
    assert s.direct_recipient_name == "Alice"


def test_direct_recipients_validation_errors():
    with pytest.raises(ConfigError, match="must be a list"):
        Settings.from_dict({"direct_recipients": "not-a-list"})

    with pytest.raises(ConfigError, match="must be valid hex"):
        Settings.from_dict({"direct_recipients": [{"pubkey": "zzzzzzzzzzzz"}]})

    with pytest.raises(ConfigError, match="at least 6 bytes"):
        Settings.from_dict({"direct_recipients": [{"pubkey": "abcd12"}]})


def test_legacy_single_recipient_migration(tmp_path):
    import json

    # 1. In-memory migration in Settings.from_dict
    s = Settings.from_dict({
        "direct_recipient_pubkey": "7E554F70A1B2C3D4",
        "direct_recipient_name": "Operator",
    })
    assert len(s.direct_recipients) == 1
    assert s.direct_recipients[0].pubkey == "7e554f70a1b2c3d4"
    assert s.direct_recipients[0].name == "Operator"

    # 2. Disk migration in load_settings
    cfg_file = tmp_path / "config.json"
    cfg_file.write_text(
        json.dumps({
            "direct_recipient_pubkey": "7E554F70A1B2C3D4",
            "direct_recipient_name": "Operator",
        }),
        encoding="utf-8",
    )
    loaded = load_settings(tmp_path)
    assert len(loaded.direct_recipients) == 1
    assert loaded.direct_recipients[0].pubkey == "7e554f70a1b2c3d4"

    persisted = json.loads(cfg_file.read_text(encoding="utf-8"))
    assert persisted["direct_recipients"] == [{"pubkey": "7e554f70a1b2c3d4", "name": "Operator"}]

    # 3. Clearing all recipients
    cleared = Settings.from_dict({
        "direct_recipients": [],
        "direct_recipient_pubkey": None,
        "direct_recipient_name": None,
    })
    assert cleared.direct_recipients == ()
    assert cleared.direct_recipient_pubkey is None


def test_legacy_3600_beacon_sanitized(tmp_path):
    # Dict with legacy 3600
    s = Settings.from_dict({"telemetry_beacon_interval_seconds": 3600})
    assert s.telemetry_beacon_interval_seconds == 0

    # With explicit flag
    s_explicit = Settings.from_dict({
        "telemetry_beacon_interval_seconds": 3600,
        "explicit_hourly_beacon": True,
    })
    assert s_explicit.telemetry_beacon_interval_seconds == 3600

    # Test disk auto-migration in load_settings
    cfg_file = tmp_path / "config.json"
    cfg_file.write_text('{"telemetry_beacon_interval_seconds": 3600}', encoding="utf-8")
    loaded = load_settings(tmp_path)
    assert loaded.telemetry_beacon_interval_seconds == 0
    # Verify file was updated on disk
    import json
    updated = json.loads(cfg_file.read_text(encoding="utf-8"))
    assert updated["telemetry_beacon_interval_seconds"] == 0
