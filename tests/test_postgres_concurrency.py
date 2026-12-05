"""Database-level concurrency checks; enabled by the PostgreSQL CI job."""

import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, delete
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.db.models import Booking, BookingStatus, CalendarOutbox, Client, Conversation

TEST_DATABASE_URL = os.getenv("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not TEST_DATABASE_URL, reason="TEST_DATABASE_URL is not configured")


def test_postgres_rejects_exactly_one_of_two_simultaneous_overlapping_bookings():
    engine = create_engine(TEST_DATABASE_URL, pool_size=4, max_overflow=0)
    marker = uuid4().hex
    clients = [Client(telegram_id=f"pg-race-{marker}-{index}") for index in range(2)]
    client_ids: list[int] = []
    try:
        with Session(engine) as db:
            db.add_all(clients)
            db.commit()
            client_ids = [client.id for client in clients]

        start_at = datetime.now(UTC) + timedelta(days=2)
        end_at = start_at + timedelta(minutes=30)
        barrier = Barrier(2)

        def attempt(index: int) -> tuple[str, str | None]:
            with Session(engine) as db:
                barrier.wait(timeout=10)
                booking = Booking(
                    client_id=client_ids[index],
                    specialist_id=f"pg-race-specialist-{marker}",
                    service_id="pg-race-service",
                    start_at=start_at,
                    end_at=end_at,
                    status=BookingStatus.CONFIRMED.value,
                    idempotency_key=f"pg-race-key-{marker}-{index}",
                )
                db.add(booking)
                try:
                    try:
                        db.commit()
                    except OperationalError as exc:
                        # A raw GiST insert can lose a deadlock before the winner commits.
                        if getattr(exc.orig, "sqlstate", None) != "40P01":
                            raise
                        db.rollback()
                        db.add(booking)
                        db.commit()
                    return "created", None
                except IntegrityError as exc:
                    constraint = getattr(getattr(exc.orig, "diag", None), "constraint_name", None)
                    db.rollback()
                    return "rejected", constraint

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(attempt, index) for index in range(2)]
            results = [future.result(timeout=20) for future in futures]

        assert sum(result[0] == "created" for result in results) == 1
        rejected = [result for result in results if result[0] == "rejected"]
        assert len(rejected) == 1
        assert rejected[0][1] == "ex_booking_no_overlap"
    finally:
        if client_ids:
            with engine.begin() as conn:
                conn.execute(delete(Booking).where(Booking.client_id.in_(client_ids)))
                conn.execute(delete(Client).where(Client.id.in_(client_ids)))
        engine.dispose()


def test_concurrent_first_messages_share_one_conversation():
    from app.main import _get_conversation

    engine = create_engine(TEST_DATABASE_URL)
    user = "test-" + uuid4().hex
    barrier = Barrier(2)

    def open_chat():
        with Session(engine) as db:
            barrier.wait(timeout=10)
            client, chat = _get_conversation(db, "telegram", user)
            ids = client.id, chat.id
            db.commit()
            return ids

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(open_chat) for _ in range(2)]
            assert futures[0].result(timeout=20) == futures[1].result(timeout=20)
    finally:
        with Session(engine) as db:
            client = db.query(Client).filter_by(telegram_id=user).one_or_none()
            if client:
                db.execute(delete(Conversation).where(Conversation.client_id == client.id))
                db.delete(client)
                db.commit()
        engine.dispose()


def test_independent_booking_workers_report_one_slot_conflict(config, monkeypatch):
    from app.booking import service

    # Separate deployed workers do not share the Python process lock.
    monkeypatch.setattr(service, "_BOOKING_LOCK", nullcontext())
    engine = create_engine(TEST_DATABASE_URL)
    barrier = Barrier(2)
    marker = uuid4().hex
    config.specialists[0].id = marker
    config.services[0].specialist_ids = [marker]
    start = (datetime.now(UTC) + timedelta(days=2)).replace(hour=10, minute=0, second=0, microsecond=0)

    def request_slot(client_id):
        with Session(engine) as db:
            barrier.wait(timeout=10)
            try:
                service.book(db, config=config, client_id=client_id, service_id="service", specialist_id=marker, start_at=start)
            except ValueError as exc:
                assert "занято" in str(exc)
                return "occupied"
            return "created"

    client_ids = []
    try:
        with Session(engine) as db:
            clients = [Client(), Client()]
            db.add_all(clients)
            db.commit()
            client_ids = [c.id for c in clients]
        with ThreadPoolExecutor(max_workers=2) as pool:
            assert sorted(pool.map(request_slot, client_ids)) == ["created", "occupied"]
        with Session(engine) as db:
            assert db.query(Booking).filter_by(specialist_id=marker).count() == 1
    finally:
        with Session(engine) as db:
            for booking in db.query(Booking).filter_by(specialist_id=marker):
                db.execute(delete(CalendarOutbox).where(CalendarOutbox.booking_id == booking.id))
                db.delete(booking)
            db.flush()
            db.execute(delete(Client).where(Client.id.in_(client_ids)))
            db.commit()
        engine.dispose()
