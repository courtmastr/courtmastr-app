## Request IDs

Every response carries an `x-request-id` header. Error bodies repeat it as `correlationId`.

```http
HTTP/2 409
x-request-id: Kx2PqH8yIAMEb3Q=
```

Log it with every failed call. When you contact support, quote the request ID, the time and the operation; that is enough for us to find the request. Never send tokens, keys or PINs.
