import asyncio

import httpx
from sqlalchemy import select

from app import main
from app.db.models import Conversation


def test_patient_chat_is_private_and_admin_reply_reaches_patient(db, monkeypatch):
    monkeypatch.setenv("BUSINESS_CONFIG", "clinic")
    first = {"Authorization": "Bearer " + "a" * 64}
    second = {"Authorization": "Bearer " + "b" * 64}
    monkeypatch.setitem(main.patient_chat.dependency_overrides, main.get_db, lambda: db)

    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
            path = "/clinic-chat/messages"
            assert (await api.get(path)).status_code == 401
            assert (await api.post(path, headers=first, json={"text": "Позовите администратора"})).is_success
            conv = db.scalars(select(Conversation)).one()
            assert conv.urgent
            main.claim_conversation(conv.id, "admin", db)
            main.admin_reply(conv.id, main.AdminReply(text="На связи"), "admin", db)
            messages = (await api.get(path, headers=first)).json()
            assert [m["role"] for m in messages] == ["client", "bot", "admin"]
            assert (await api.get(path, headers=first, params={"after": messages[-2]["id"]})).json() == messages[-1:]
            assert (await api.get(path, headers=second)).json() == []
    asyncio.run(check())


def test_patient_catalog_reads_active_config_without_internal_settings(config, monkeypatch):
    monkeypatch.setenv("BUSINESS_CONFIG", "clinic")
    monkeypatch.setattr(main, "get_config", lambda: config)
    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
            config.services[0].price = 1234
            response = await api.get("/clinic-chat/catalog")
            assert response.headers["cache-control"] == "no-store"
            assert response.json()["services"][0]["price"] == 1234
            assert set(response.json()) == {"services", "specialists", "timezone"}
            monkeypatch.setenv("BUSINESS_CONFIG", "barbershop")
            assert (await api.get("/clinic-chat/catalog")).status_code == 404
    asyncio.run(check())
