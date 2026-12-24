from typing import Dict, List, Optional

from llm_models import chat_completion, llm_config


async def request_chat_completion(
    *,
    messages: List[Dict[str, str]],
    temperature: float = 0.0,
    max_tokens: Optional[int] = None,
    fast: bool = False,
) -> str:
    """Globe-facing call: FAST_MODEL for bulk extraction, PRIMARY_MODEL for reports."""
    return await chat_completion(
        messages,
        config=llm_config("FAST_MODEL" if fast else "PRIMARY_MODEL"),
        temperature=temperature,
        max_tokens=min(max(max_tokens or 1000, 1), 2000),
    )
