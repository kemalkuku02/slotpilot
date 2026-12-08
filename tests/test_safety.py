import json
import httpx

from app.agent.engine import Agent, guard_price_claims, is_explicit_confirmation
from app.agent.provider import FakeLLM, tool_call
from app.db.models import Booking, Client, Conversation, Message, PendingBooking
from app.booking.service import book, find_slots
from app.config.loader import load_config
from datetime import date, datetime, time, timedelta, timezone
from app.safety.filters import PIIMask, check_red_flags, needs_secondary_triage, normalize


def test_red_flags_normalize_case_and_yo(config):
    assert check_red_flags("У меня ОСТРАЯ   БОЛЬ", config.red_flags.keywords)
    assert normalize("Ёж") == "еж"


def test_personal_data_mask_and_restore():
    mask = PIIMask()
    source = "Позвоните +7 999 123-45-67, email user@example.com, я Алексей Иванов"
    safe = mask.mask(source)
    assert "+7 999 123-45-67" not in safe
    assert "user@example.com" not in safe
    assert "Алексей Иванов" not in safe
    assert mask.unmask(safe) == source


def test_price_guard_keeps_configured_price_and_replaces_wrong_claim(config):
    assert guard_price_claims("Стоимость 1 000 рублей.", config) == "Стоимость 1 000 рублей."
    safe = guard_price_claims("Услуга стоит 9 999 рублей", config)
    assert "9 999" not in safe
    assert "1000" in safe


def test_orthodontic_and_general_dental_quotes_use_different_catalog_rows(db):
    config = load_config("configs/clinic.yaml")
    client = Client(telegram_id="dental-quotes")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.commit()
    model = FakeLLM([])
    agent = Agent(model)

    ortho = agent.reply(db, client, conversation, "Сколько стоит консультация у ортодонта?", config)
    general = agent.reply(db, client, conversation, "Сколько стоит консультация у стоматолога?", config)
    assert "Консультация ортодонта — 2500 ₽, 40 мин." in ortho
    assert "Консультация стоматолога-терапевта — 2000 ₽, 30 мин." in general
    assert model.requests == []


def test_model_cannot_claim_booking_is_confirmed_without_a_write(db, config):
    client = Client(telegram_id="false-booking-claim")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.commit()
    model = FakeLLM([{"role": "assistant", "content": "Ваша запись подтверждена."}])

    answer = Agent(model).reply(db, client, conversation, "Хочу записаться", config)

    assert "Не могу подтвердить" in answer
    assert db.query(Booking).count() == 0


def test_provider_sends_one_fallback_after_five_failures_without_transfer(db, config, monkeypatch):
    class Unavailable:
        calls = 0

        def complete(self, messages, tools):
            self.calls += 1
            raise httpx.ConnectError("offline")

    waits = []
    monkeypatch.setattr("app.agent.engine.sleep", waits.append)
    client = Client(telegram_id="model-failure")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.commit()
    model = Unavailable()
    answer = Agent(model).reply(db, client, conversation, "Здравствуйте", config)
    assert "повторите запрос" in answer and model.calls == 5
    assert waits == [1, 2, 4, 8]
    assert [row.text for row in db.query(Message).filter_by(role="bot")] == [answer]
    assert conversation.status == "BOT"


def test_retry_reuses_history_and_sends_only_real_reply(db, config, monkeypatch):
    class Model:
        requests = []

        def complete(self, messages, tools):
            self.requests.append(messages)
            if len(self.requests) < 5:
                return {"content": ""}
            return {"content": "Могу предложить пятницу."}

    monkeypatch.setattr("app.agent.engine.sleep", lambda _: None)
    client = Client(telegram_id="retry-context")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.flush()
    db.add_all([Message(conversation_id=conversation.id, role="client", text=text)
                for text in ("Мне удобна пятница.", "Что можно подобрать?")])
    db.commit()
    model = Model()
    answer = Agent(model).reply(db, client, conversation, "Что можно подобрать?", config)

    assert answer == "Могу предложить пятницу."
    assert len(model.requests) == 5
    assert all(request[1:] == model.requests[0][1:] for request in model.requests)
    assert [row.text for row in db.query(Message).filter_by(role="bot")] == [answer]


def test_groq_ratelimit_keeps_fallback_until_retry_after(db, config, monkeypatch):
    class RateLimited:
        calls = 0

        def complete(self, messages, tools):
            self.calls += 1
            if self.calls > 1:
                return {"content": "Groq снова доступен."}
            request = httpx.Request("POST", "https://example.test")
            response = httpx.Response(429, request=request, headers={"Retry-After": "120"})
            response.raise_for_status()

    clock = [100.0]
    monkeypatch.setattr("app.agent.engine.monotonic", lambda: clock[0])
    client = Client(telegram_id="model-fallback")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.commit()
    local = FakeLLM([{"content": "Здравствуйте!"}, {"content": "Локальный ответ."}])
    cloud = RateLimited()
    agent = Agent(cloud, fallback=local)
    assert agent.reply(db, client, conversation, "Добрый день", config) == "Здравствуйте!"
    clock[0] = 219
    assert agent.reply(db, client, conversation, "Вы на связи?", config) == "Локальный ответ."
    assert cloud.calls == 1
    clock[0] = 220
    assert agent.reply(db, client, conversation, "А теперь?", config) == "Groq снова доступен."
    assert cloud.calls == 2 and len(local.requests) == 2


def test_nearest_slots_uses_client_history_without_model(db):
    config = load_config("configs/clinic.yaml")
    client = Client(telegram_id="nearest-slot")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="Хочу лечение кариеса"))
    db.commit()
    model = FakeLLM([])
    answer = Agent(model).reply(db, client, conversation, "Ближайшую дату давай", config)
    assert "Ближайшее время" in answer and "Д-р Волков" in answer
    assert model.requests == []


def test_retry_stops_if_new_client_message_arrives(db, config, monkeypatch):
    calls = []

    class Unavailable:
        def complete(self, messages, tools):
            calls.append(messages)
            raise httpx.ConnectError("offline")

    client = Client(telegram_id="superseded-retry")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="Первый вопрос"))
    db.commit()

    def receive_new(_):
        db.add(Message(conversation_id=conversation.id, role="client", text="Другой вопрос"))
        db.commit()

    monkeypatch.setattr("app.agent.engine.sleep", receive_new)
    assert Agent(Unavailable()).reply(db, client, conversation, "Первый вопрос", config) is None
    assert len(calls) == 1


def test_history_includes_messages_older_than_twelve(db, config):
    client = Client(telegram_id="whole-history")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.flush()
    for i in range(18):
        db.add(Message(conversation_id=conversation.id, role="client", text=f"Сообщение {i}"))
    db.commit()

    model = FakeLLM([{"role": "assistant", "content": "Понял."}])
    Agent(model).reply(db, client, conversation, "Сообщение 17", config)
    assert [turn["content"] for turn in model.requests[0][1:]] == [f"Сообщение {i}" for i in range(18)]


def test_long_history_summary_is_persisted_and_reused(db, config):
    class SummarizingModel:
        def __init__(self):
            self.summary_inputs = []
            self.chat_context = None

        def complete(self, messages, tools):
            if not tools:
                self.summary_inputs.append(messages[-1]["content"])
                return {"content": "Клиент предпочитает пятницу."}
            self.chat_context = messages
            return {"content": "Могу предложить пятницу."}

    client = Client(telegram_id="long-history")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="Предпочитаю пятницу. +79990000000"))
    for _ in range(10):
        db.add(Message(conversation_id=conversation.id, role="bot", text="Предложение по времени. " * 27))
    db.commit()
    first = SummarizingModel()
    Agent(first).reply(db, client, conversation, "Какой день подойдёт?", config)
    assert first.summary_inputs and "Предпочитаю пятницу." in first.summary_inputs[0]
    assert "+79990000000" not in first.summary_inputs[0]
    assert conversation.memory_through_id is not None
    db.expire_all()

    second = SummarizingModel()
    Agent(second).reply(db, client, conversation, "Продолжим?", config)
    assert not second.summary_inputs
    assert any("Клиент предпочитает пятницу." in turn["content"] for turn in second.chat_context)


def test_exact_request_preserves_clinic_time_through_confirmation(db, config):
    config.timezone = "Europe/Moscow"
    client = Client(telegram_id="exact-local-booking")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id)
    db.add(conversation)
    db.commit()
    model = FakeLLM([])
    agent = Agent(model)
    day = date.today() + timedelta(days=2)

    answer = agent.reply(db, client, conversation, (
        f"Запиши меня на Service к Specialist {day:%d.%m.%Y} в 10:00. "
        "Меня зовут Иван Тестов, телефон +79990000000."
    ), config)
    assert "в 10:00" in answer and "Подтверждаю" in answer
    assert db.query(Booking).count() == 0
    db.expire_all()

    answer = agent.reply(db, client, conversation, "Подтверждаю", config)
    assert "в 10:00" in answer
    assert db.query(Booking).one().start_at.hour == 7
    assert model.requests == []


def test_booking_requires_confirmation_after_fixed_quote(db, config):
    client = Client(telegram_id="confirm-user")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    day = date.today() + timedelta(days=2)
    slot = find_slots(db, config, "service", day, day)[0]
    db.add(Message(conversation_id=conversation.id, role="client", text="Хочу записаться"))
    db.commit()
    fake = FakeLLM([tool_call("prepare_booking", {
        "service_id": "service", "specialist_id": "one", "start_at": slot["start_at"],
        "name": "Алексей Иванов", "phone": "+79990000000",
    })])
    quote = Agent(fake).reply(db, client, conversation, "Хочу записаться", config)
    assert quote.startswith("Проверьте детали:")
    assert db.query(Booking).count() == 0
    assert db.query(PendingBooking).count() == 1
    db.add(Message(conversation_id=conversation.id, role="client", text="Подтверждаю"))
    db.commit()
    Agent(FakeLLM([])).reply(db, client, conversation, "Подтверждаю", config)
    assert db.query(Booking).count() == 1
    assert db.query(PendingBooking).one().status == "booked"


def test_plain_yes_is_not_explicit_booking_confirmation():
    assert not is_explicit_confirmation("да")
    assert not is_explicit_confirmation("да, но можно позже?")
    assert is_explicit_confirmation("Да, подтверждаю!")


def test_urgent_message_escalates_before_llm(db, config):
    client = Client(telegram_id="safety-user")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="У меня аллергия"))
    db.commit()
    reply = Agent(provider=None).reply(db, client, conversation, "У меня аллергия", config)
    assert conversation.status == "BOT"
    assert conversation.urgent
    assert reply == config.red_flags.reply


def test_ambiguous_symptom_uses_secondary_triage_and_escalates(db, config):
    client = Client(telegram_id="symptom-user")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="У меня ноет зуб и припухла десна"))
    db.commit()
    fake = FakeLLM([{"role": "assistant", "content": '{"urgent": true}'}])

    reply = Agent(fake).reply(db, client, conversation, "У меня ноет зуб и припухла десна", config)

    assert conversation.status == "BOT"
    assert conversation.urgent
    assert reply == config.red_flags.reply
    assert len(fake.requests) == 1
    assert fake.requests[0][0]["role"] == "system"


def test_ambiguous_nonurgent_symptom_continues_to_regular_agent(db, config):
    client = Client(telegram_id="mild-symptom-user")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="Зуб иногда ноет после холодной воды"))
    db.commit()
    fake = FakeLLM([
        {"role": "assistant", "content": '{"urgent": false}'},
        {"role": "assistant", "content": "Могу помочь подобрать время для записи."},
    ])

    reply = Agent(fake).reply(db, client, conversation, "Зуб иногда ноет после холодной воды", config)

    assert conversation.status == "BOT"
    assert reply == "Могу помочь подобрать время для записи."
    assert len(fake.requests) == 2


def test_secondary_triage_fails_closed_on_invalid_classifier_response(db, config):
    client = Client(telegram_id="uncertain-symptom-user")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="У меня кровь и болит десна"))
    db.commit()
    fake = FakeLLM([{"role": "assistant", "content": "Не могу определить."}])

    Agent(fake).reply(db, client, conversation, "У меня кровь и болит десна", config)

    assert conversation.status == "BOT"
    assert conversation.urgent


def test_secondary_triage_only_runs_for_symptom_candidates(db, config):
    client = Client(telegram_id="routine-user")
    db.add(client)
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    db.add(Message(conversation_id=conversation.id, role="client", text="Запишите меня на чистку"))
    db.commit()
    fake = FakeLLM([{"role": "assistant", "content": "Подберу время."}])

    Agent(fake).reply(db, client, conversation, "Запишите меня на чистку", config)

    assert len(fake.requests) == 1
    assert needs_secondary_triage("Запишите меня на чистку") is False


def test_customer_can_only_see_their_own_future_bookings(db, config):
    client = Client(telegram_id="booking-owner")
    other = Client(telegram_id="other-booking-owner")
    db.add_all([client, other])
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    day = date.today() + timedelta(days=2)
    slots = find_slots(db, config, "service", day, day, limit=2)
    own_booking = book(db, config=config, client_id=client.id, service_id="service", specialist_id="one",
                       start_at=datetime.fromisoformat(slots[0]["start_at"]), idempotency_key="owner-booking")
    other_slot = find_slots(db, config, "service", day, day, limit=1)[0]
    book(db, config=config, client_id=other.id, service_id="service", specialist_id="one",
         start_at=datetime.fromisoformat(other_slot["start_at"]), idempotency_key="other-booking")
    db.add(Message(conversation_id=conversation.id, role="client", text="Покажи мои записи"))
    db.commit()
    fake = FakeLLM([tool_call("get_my_bookings", {}), {"role": "assistant", "content": "Вот ваши записи."}])

    Agent(fake).reply(db, client, conversation, "Покажи мои записи", config)

    tool_result = next(message for message in fake.requests[1] if message.get("role") == "tool")
    bookings = json.loads(tool_result["content"])
    assert [item["booking_id"] for item in bookings] == [own_booking.id]


def test_confirmation_handles_slot_taken_after_offer(db, config):
    client = Client(telegram_id="pending-owner")
    competitor = Client(telegram_id="pending-competitor")
    db.add_all([client, competitor])
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    day = date.today() + timedelta(days=2)
    slot = find_slots(db, config, "service", day, day)[0]
    db.add(Message(conversation_id=conversation.id, role="client", text="Хочу записаться"))
    db.commit()
    fake = FakeLLM([tool_call("prepare_booking", {
        "service_id": "service", "specialist_id": slot["specialist_id"], "start_at": slot["start_at"],
        "name": "Алексей Иванов", "phone": "+79990000000",
    })])
    Agent(fake).reply(db, client, conversation, "Хочу записаться", config)
    pending = db.query(PendingBooking).one()
    book(db, config=config, client_id=competitor.id, service_id="service", specialist_id=slot["specialist_id"],
         start_at=datetime.fromisoformat(slot["start_at"]), idempotency_key="competitor-booking")

    db.add(Message(conversation_id=conversation.id, role="client", text="Подтверждаю"))
    db.commit()
    answer = Agent(FakeLLM([])).reply(db, client, conversation, "Подтверждаю", config)

    assert "время уже заняли" in answer
    assert pending.status == "cancelled"
    assert db.query(Booking).count() == 1


def test_agent_cannot_cancel_another_clients_booking(db, config):
    client = Client(telegram_id="cancel-owner")
    other = Client(telegram_id="cancel-other")
    db.add_all([client, other])
    db.flush()
    conversation = Conversation(client_id=client.id, channel="telegram")
    db.add(conversation)
    db.flush()
    day = date.today() + timedelta(days=2)
    own_slot = find_slots(db, config, "service", day, day, limit=1)[0]
    own = book(db, config=config, client_id=client.id, service_id="service", specialist_id="one",
               start_at=datetime.fromisoformat(own_slot["start_at"]), idempotency_key="cancel-own")
    other_slot = find_slots(db, config, "service", day, day, limit=1)[0]
    foreign = book(db, config=config, client_id=other.id, service_id="service", specialist_id="one",
                   start_at=datetime.fromisoformat(other_slot["start_at"]), idempotency_key="cancel-foreign")

    db.add(Message(conversation_id=conversation.id, role="client", text="Отмени запись"))
    db.commit()
    reply = Agent(FakeLLM([
        tool_call("cancel", {"booking_id": foreign.id}),
        {"role": "assistant", "content": "Не удалось найти вашу запись."},
    ])).reply(db, client, conversation, "Отмени запись", config)
    assert reply == "Не удалось найти вашу запись."
    assert db.get(Booking, foreign.id).status == "confirmed"

    db.add(Message(conversation_id=conversation.id, role="client", text="Отмени мою запись"))
    db.commit()
    Agent(FakeLLM([
        tool_call("cancel", {"booking_id": own.id}),
        {"role": "assistant", "content": "Запись отменена."},
    ])).reply(db, client, conversation, "Отмени мою запись", config)
    assert db.get(Booking, own.id).status == "cancelled"


def test_nearest_with_date_constraints_does_not_run_unfiltered_search(db, config):
    conv = Conversation(client_id=1)
    for constraint in ("на выходных", "15 января", "сегодня", "днем"):
        text = f"Ближайшее время на {config.services[0].name} {constraint}"
        assert Agent._nearest_slots(db, conv, text, config) is None
