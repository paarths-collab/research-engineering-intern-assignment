"""A model change must not be hidden by answers an older model left in the cache."""
from streamgraph2.routers import cluster


def test_cached_answers_are_kept_per_model(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert cluster._for_model("topics") == "topics"  # no AI configured: older answers still help
    monkeypatch.setenv("OPENAI_API_KEY", "sk-x")
    monkeypatch.setenv("OPENAI_MODEL", "gpt-6.1-terra")
    first = cluster._for_model("topics")
    monkeypatch.setenv("OPENAI_MODEL", "gpt-6-sol")
    assert len({"topics", first, cluster._for_model("topics")}) == 3


def test_failures_cached_by_older_versions_are_not_shown():
    assert not cluster._usable({"brief": "[SOME_API_KEY not configured on the server]"})
    assert not cluster._usable({"brief": "[Analysis unavailable: timeout]"})
    assert cluster._usable({"brief": "## A real brief"})
