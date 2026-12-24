"""Public servers must not let visitors start a paid pipeline run."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import pipeline


@pytest.fixture
def client(monkeypatch):
    runs = []

    async def fake_run():
        runs.append(1)

    monkeypatch.setattr(pipeline, "run_pipeline", fake_run)
    app = FastAPI()
    app.include_router(pipeline.router)
    return TestClient(app), runs


def test_pipeline_runs_are_off_by_default(client, monkeypatch):
    monkeypatch.delenv("GLOBE_PIPELINE_ENABLED", raising=False)
    http, runs = client
    assert http.post("/pipeline/run").status_code == 403
    assert http.post("/pipeline/run/sync").status_code == 403
    assert http.get("/pipeline/status").status_code == 200
    assert runs == []


def test_pipeline_runs_when_enabled(client, monkeypatch):
    monkeypatch.setenv("GLOBE_PIPELINE_ENABLED", "true")
    http, runs = client
    assert http.post("/pipeline/run").json()["status"] == "running"
    assert runs == [1]
