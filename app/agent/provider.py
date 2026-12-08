import json
import math
import os
from typing import Any, Protocol

import httpx


class LLMProvider(Protocol):
    def complete(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]: ...


class OpenAICompatibleProvider:
    """Chat Completions adapter for OpenAI-compatible APIs; only the adapter is provider-specific."""

    def __init__(self, api_key: str, model: str, base_url: str = "https://api.openai.com/v1", timeout: float = 150):
        self.api_key = api_key
        self.model = model
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.last_usage: dict[str, int] | None = None

    @classmethod
    def from_env(cls, prefix: str = "LLM_"):
        key = os.getenv(prefix + "API_KEY")
        if not key:
            return None
        raw_timeout = os.getenv(prefix + "TIMEOUT_SECONDS", "150")
        try:
            timeout = float(raw_timeout)
        except ValueError:
            timeout = 150
        if not math.isfinite(timeout) or timeout <= 0:
            timeout = 150
        default_url = "https://api.openai.com/v1" if prefix == "LLM_" else ""
        base_url = os.getenv(prefix + "BASE_URL", default_url)
        if not base_url:
            return None
        return cls(key, os.getenv(prefix + "MODEL", "gpt-4o-mini"), base_url, timeout=timeout)

    def complete(self, messages, tools):
        self.last_usage = None
        body = {"model": self.model, "messages": messages, "temperature": 0.2}
        if tools:
            body.update(tools=tools, tool_choice="auto")
        response = httpx.post(
            f"{self.base_url}/chat/completions",
            headers={"Authorization": f"Bearer {self.api_key}"},
            json=body,
            timeout=httpx.Timeout(self.timeout, connect=min(8, self.timeout)),
        )
        response.raise_for_status()
        payload = response.json()
        try:
            choice = payload["choices"][0]
            message = choice["message"]
        except (KeyError, IndexError, TypeError) as exc:
            raise ValueError("Invalid completion response") from exc
        if choice.get("finish_reason") == "length":
            raise ValueError("Incomplete model response")
        if not isinstance(message, dict):
            raise ValueError("Invalid assistant message")
        usage = payload.get("usage")
        if isinstance(usage, dict):
            prompt_tokens = usage.get("prompt_tokens")
            completion_tokens = usage.get("completion_tokens")
            if (isinstance(prompt_tokens, int) and not isinstance(prompt_tokens, bool)
                    and isinstance(completion_tokens, int) and not isinstance(completion_tokens, bool)):
                self.last_usage = {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                }
        return message


class FakeLLM:
    """Deterministic test adapter. Responses are consumed in order."""

    def __init__(self, responses: list[dict[str, Any]]):
        self.responses = list(responses)
        self.requests: list[list[dict[str, Any]]] = []

    def complete(self, messages, tools):
        self.requests.append(messages)
        if not self.responses:
            return {"role": "assistant", "content": "Сейчас не могу продолжить. Передал диалог администратору."}
        return self.responses.pop(0)


def tool_call(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {"role": "assistant", "tool_calls": [{"id": "fake-call", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments, ensure_ascii=False)}}]}
