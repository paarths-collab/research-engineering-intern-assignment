"""The timeline given to the model pairs every date with its source, oldest first."""
from app.api.routes.events import _dated_titles


def test_dates_are_ordered_across_formats_and_keep_their_titles():
    posts = [{"timestamp": "2026-03-14T01:00:00+00:00", "title": "post"}, {"timestamp": None, "title": "undated"}]
    articles = [
        {"published": "Tue, 21 Jul 2026 07:00:00 GMT", "title": "latest", "source": "Axios"},
        {"published": "Fri, 13 Mar 2026 07:00:00 GMT", "title": "first"},
    ]
    result = _dated_titles(posts, articles)
    assert [item["title"] for item in result] == ["first", "post", "latest"]
    assert result[2] == {"date": "Tue, 21 Jul 2026 07:00:00 GMT", "source": "Axios", "title": "latest"}
