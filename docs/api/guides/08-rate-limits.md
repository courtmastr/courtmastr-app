## Rate limits

Limits keep the service fast for every club. When you go over one you get `429 Too Many Requests` with a `Retry-After` header: wait that many seconds, then retry.

| Limit | Applies to |
|---|---|
| 600 requests per minute | Each partner API key, across all operations. |
| Per-operation limits | Some sensitive operations, such as PIN sign-in, scoring, check-in and creating partner keys. Each one states its limit under **Rate limit**. |
| Account limits | A shared ceiling across the whole API that protects the service. Normal use never reaches it. |

How to stay inside the limits:

- Back off on `429` and on `5xx`: wait `Retry-After`, or use exponential backoff with jitter if it is missing.
- Use bulk operations: member sync and roster import take up to 100 rows per call.
- Poll changes, not everything: the org change feed returns only what changed.
- Cache GET responses and send `If-None-Match` where offered.

Partner key owners can see daily request counts, including refused requests, with `getPartnerCredentialUsage`.
