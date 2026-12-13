# a2app-sdk (Python)

Python client SDK for the A2App protocol — the first additional SDK, giving Python harnesses (hermes-agent, CraftBot) a native client. Generated from [`spec/`](../../spec/); ships a thin harness for [`conformance/`](../../conformance/). Not part of the pnpm workspace.

```python
from a2app import A2AppClient, A2AppUnreachableError, mcp_endpoint, transport_order

app = A2AppClient("http://127.0.0.1:8090", token=token)  # timeout=15.0 seconds; 0 waits forever
identity = app.identity()                      # sent without the token; None when no Agent App answers
assert identity and app.protocol_supported(identity["protocol"])
app.pin_to(identity["app"]["id"])              # X-A2App-App: another app at this address answers 409 app_mismatch

transport_order(identity)                      # e.g. ["cli", "mcp", "http"]
mcp_endpoint(app.base_url, identity)           # the app's MCP URL on this origin, or None

app.get_record("tasks", "b-1?x")               # every id and name is one encoded path segment
app.describe(["sales", "invoices", "2026/1"])  # a list when a segment holds a slash
```

- **Protocol:** 0.2. Apps that report 0.1 (or 1.0, its alias) are operated too.
- **Answers:** a refusal is a response, not an exception: read `code`. An app that cannot be reached, or stays silent for `timeout` seconds, raises `A2AppUnreachableError`.
- **Redirects** are never followed, so the token stays at `base_url`. The 3xx is the response.
- **Names:** `""`, `"."` and `".."` cannot be one path segment and raise `ValueError`.
- **The pin:** only an app whose identity publishes `transports` checks it. For any other, compare `identity["app"]["id"]` yourself.

Standard library only, Python 3.9 or later. Test with `python tests/test_sdk.py`.
