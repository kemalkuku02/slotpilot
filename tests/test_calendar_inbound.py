from datetime import UTC, datetime, time, timedelta
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app import main
from app.booking.service import book, find_slots
from app.calendar import availability
from app.db.models import Booking, CalendarOutbox, Client


@pytest.fixture
def google(monkeypatch):
    provider = SimpleNamespace(calendar_id="test-calendar", events=[])
    provider.list_events = lambda *_: provider.events
    monkeypatch.setattr(availability, "configured_google", lambda: provider)
    monkeypatch.setattr(main, "configured_google", lambda: provider)
    return provider


@pytest.fixture
def start():
    return datetime.combine(datetime.now(UTC).date() + timedelta(days=2), time(10), UTC)


def event(start, *, title="[one] Визит", event_id="external-1"):
    return {
        "id": event_id, "summary": title,
        "start": {"dateTime": start.isoformat()},
        "end": {"dateTime": (start + timedelta(minutes=30)).isoformat()},
    }


def test_new_google_event_blocks_confirmation_before_import(db, config, google, start):
    client = Client(name="Тест")
    db.add(client)
    db.commit()
    assert find_slots(db, config, "service", start.date(), start.date())
    google.events = [event(start)]
    with pytest.raises(ValueError, match="занято в Google"):
        book(db, config=config, client_id=client.id, service_id="service", specialist_id="one", start_at=start)
    assert db.scalar(select(Booking)) is None


def test_import_updates_agenda_and_releases_deleted_time(db, config, google, start, monkeypatch):
    monkeypatch.setattr(main, "get_config", lambda: config)
    google.events = [event(start), {
        **event(start + timedelta(hours=1), event_id="transparent"),
        "transparency": "transparent",
    }]
    availability.sync_google_busy(db, config, google)
    calendar = main.admin_calendar(start.date(), start.date(), "admin", db)
    assert [row["title"] for row in calendar["google_busy"]] == ["Визит"]
    assert calendar["google_busy"][0]["specialist_id"] == "one"
    assert calendar["google"]["checked_at"]
    assert start.isoformat() not in {slot["start_at"] for slot in find_slots(db, config, "service", start.date(), start.date())}

    moved = start + timedelta(hours=1)
    google.events = [event(moved)]
    availability.sync_google_busy(db, config, google)
    slots = {slot["start_at"] for slot in find_slots(db, config, "service", start.date(), start.date())}
    assert start.isoformat() in slots
    assert moved.isoformat() not in slots

    google.events = []
    availability.sync_google_busy(db, config, google)
    assert main.admin_calendar(start.date(), start.date(), "admin", db)["google_busy"] == []
    assert start.isoformat() in {slot["start_at"] for slot in find_slots(db, config, "service", start.date(), start.date())}


def test_manual_booking_reserves_slot_and_is_queued_for_google(db, config, google, start, monkeypatch):
    monkeypatch.setattr(main, "get_config", lambda: config)
    payload = main.ManualBookingRequest(name="Тестовый клиент", service_id="service", specialist_id="one", start_at=start)
    result = main.admin_create_booking(payload, "admin", db)
    assert db.scalar(select(CalendarOutbox)).booking_id == result["id"]
    calendar = main.admin_calendar(start.date(), start.date(), "admin", db)
    assert calendar["bookings"][0]["client"] == payload.name

    with pytest.raises(HTTPException) as collision:
        main.admin_create_booking(payload, "admin", db)
    assert collision.value.status_code == 409
    assert len(list(db.scalars(select(Client)))) == 1

    main.admin_cancel_booking(result["id"], main.ManualCancellation(confirmed=True), "admin", db)
    assert start.isoformat() in {slot["start_at"] for slot in find_slots(db, config, "service", start.date(), start.date())}


def test_google_failure_prevents_manual_booking_and_rolls_back_client(db, config, google, start, monkeypatch):
    monkeypatch.setattr(main, "get_config", lambda: config)

    def offline(*args):
        raise httpx.ConnectError("offline")

    google.list_events = offline
    payload = main.ManualBookingRequest(name="Тестовый клиент", service_id="service", specialist_id="one", start_at=start)
    with pytest.raises(HTTPException) as unavailable:
        main.admin_create_booking(payload, "admin", db)
    assert unavailable.value.status_code == 503
    assert db.scalar(select(Client)) is None
