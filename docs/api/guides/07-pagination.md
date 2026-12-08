## Pagination

List operations return results in pages, using cursors.

```bash
curl "$CM/tournaments/$T/registrations?limit=50" -H "Authorization: Bearer $TOKEN"
```

```json
{
  "items": [ { "id": "r_1" }, { "id": "r_2" } ],
  "nextCursor": "eyJrIjoiUkVHIzAxSjhaIn0"
}
```

- `limit` sets the page size: 1 to 100, default 25 (some lists differ; each says so).
- When `nextCursor` is a string, pass it as `cursor` to get the next page. When it is `null`, you have everything.
- Cursors are opaque. Don't build or edit them, and don't store them for long: they may expire.
- Keep every other parameter the same while paging.

```python
import os, requests

def all_registrations(tournament_id):
    url = f"{os.environ['CM']}/tournaments/{tournament_id}/registrations"
    headers = {"Authorization": f"Bearer {os.environ['TOKEN']}"}
    params = {"limit": 100}
    while True:
        page = requests.get(url, headers=headers, params=params, timeout=30).json()
        yield from page["items"]
        if not page.get("nextCursor"):
            return
        params["cursor"] = page["nextCursor"]
```

A few small lists (levels, displays, court blocks, partner credentials) return everything in one response and take no cursor. The org change feed pages forward with `after` instead of `cursor`; see the [Partner integration guide](#description/partner-integration-guide).
