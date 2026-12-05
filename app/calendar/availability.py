import hashlib
import os
import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import httpx
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.calendar.google import GoogleCalendar
from app.config.schema import BusinessConfig
from app.db.models import Booking, BookingStatus, GoogleBusyBlock, GoogleSyncState, utcnow


class CalendarUnavailable(ValueError):
    pass


@dataclass(frozen=True)
class BusyEvent:
    event_id: str
    title: str
    specialist_id: str | None
    start_at: datetime
    end_at: datetime


def configured_google() -> GoogleCalendar | None:
    if os.getenv("GOOGLE_IMPORT_ENABLED", "").lower() not in {"1", "true", "yes"}:
        return None
    provider = GoogleCalendar()
    has_oauth = all((provider.client_id, provider.client_secret, provider.refresh_token))
    return provider if has_oauth or provider.access_token else None


def calendar_key(provider: GoogleCalendar) -> str:
    return hashlib.sha256(provider.calendar_id.encode()).hexdigest()


def as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _event_time(value: dict, fallback_zone: str) -> datetime:
    zone = ZoneInfo(value.get("timeZone") or fallback_zone)
    if "dateTime" in value:
        moment = datetime.fromisoformat(value["dateTime"])
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=zone)
    else:
        moment = datetime.combine(date.fromisoformat(value["date"]), time.min, zone)
    return moment.astimezone(UTC)


def read_busy_events(
    db: Session, config: BusinessConfig, provider: GoogleCalendar, start: datetime, end: datetime,
) -> list[BusyEvent]:
    events = provider.list_events(start, end)
    tags = {}
    for event in events:
        tag = (event.get("extendedProperties") or {}).get("private", {}).get("slotpilotBookingId")
        if isinstance(tag, str) and re.fullmatch(r"[1-9][0-9]{0,8}", tag):
            if hashlib.sha256(tag.encode()).hexdigest() == event.get("id"):
                tags[event["id"]] = int(tag)
    local_bookings = {}
    if tags:
        local_bookings = {
            booking.id: booking for booking in db.scalars(select(Booking).where(Booking.id.in_(set(tags.values()))))
        }

    specialists = {specialist.id for specialist in config.specialists}
    busy = []
    for event in events:
        if event.get("status") == "cancelled" or event.get("transparency") == "transparent":
            continue
        zone = event.get("calendarTimeZone") or config.timezone
        start_at = _event_time(event["start"], zone)
        end_at = _event_time(event["end"], zone)
        if start_at >= end or end_at <= start or end_at <= start_at:
            continue
        local = local_bookings.get(tags.get(event["id"]))
        if local and (local.status == BookingStatus.CANCELLED.value or
                      (start_at == as_utc(local.start_at) and end_at == as_utc(local.end_at))):
            continue
        raw_title = event.get("summary") or "Занято в Google Calendar"
        prefix = re.match(r"^\[([a-z0-9_-]+)\]\s*", raw_title)
        specialist = local.specialist_id if local else None
        if prefix and prefix[1] in specialists:
            specialist = prefix[1]
            raw_title = raw_title[prefix.end():] or "Занято в Google Calendar"
        busy.append(BusyEvent(event["id"], raw_title[:200], specialist, start_at, end_at))
    return busy


def sync_google_busy(db: Session, config: BusinessConfig, provider: GoogleCalendar) -> int:
    now = utcnow()
    events = read_busy_events(db, config, provider, now - timedelta(days=14), now + timedelta(days=366))
    key = calendar_key(provider)
    db.execute(delete(GoogleBusyBlock).where(GoogleBusyBlock.calendar_key == key))
    for event in {event.event_id: event for event in events}.values():
        db.add(GoogleBusyBlock(
            calendar_key=key, event_id=event.event_id, title=event.title, specialist_id=event.specialist_id,
            start_at=event.start_at, end_at=event.end_at,
        ))
    state = db.get(GoogleSyncState, key)
    if state:
        state.checked_at = now
    else:
        db.add(GoogleSyncState(calendar_key=key, checked_at=now))
    db.commit()
    return len(events)


def cached_blocks(db: Session, start: datetime, end: datetime) -> list[GoogleBusyBlock]:
    provider = configured_google()
    if provider is None:
        return []
    query = select(GoogleBusyBlock).where(
        GoogleBusyBlock.calendar_key == calendar_key(provider),
        GoogleBusyBlock.start_at < end, GoogleBusyBlock.end_at > start,
    )
    return list(db.scalars(query))


def ensure_google_available(
    db: Session, config: BusinessConfig, specialist_id: str, start: datetime, end: datetime,
) -> None:
    provider = configured_google()
    if provider is None:
        return
    try:
        busy = read_busy_events(db, config, provider, start, end)
    except (httpx.HTTPError, KeyError, ValueError, RuntimeError) as exc:
        raise CalendarUnavailable("Не удалось проверить Google Calendar. Попробуйте ещё раз позже.") from exc
    if any(event.specialist_id in (None, specialist_id) for event in busy):
        raise ValueError("Это время занято в Google Calendar")
