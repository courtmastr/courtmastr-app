## Versioning

The version is in the path: `/v1`. Everything in v1 stays compatible.

### Changes we make without notice

These are additive. A correct client keeps working.

- New operations, new optional request fields and new query parameters.
- New response fields and new enum values in responses.
- New error `code` values.
- Higher limits.

Your client must ignore response fields it doesn't know, treat an unknown enum value as "other", and branch on HTTP status first and `code` second.

### Breaking changes

A breaking change is anything that can make a correct v1 client fail: removing or renaming an operation or field, narrowing a type or limit, making an optional field required, refusing a call that used to be allowed, or changing what a value means.

- Breaking changes ship under a new major path, `/v2`. `/v1` keeps running for at least 12 months after `/v2` is generally available.
- The only exception is a security fix. We announce it to every partner with an active key and keep the old behavior as long as the fix allows.
- A deprecated operation or field is marked deprecated in this reference. A deprecated operation answers with a `Deprecation` header ([RFC 9745](https://www.rfc-editor.org/rfc/rfc9745)) and a `Sunset` header ([RFC 8594](https://www.rfc-editor.org/rfc/rfc8594)) at least 180 days before it is removed.

The contract's version number follows semantic versioning. Every pull request that changes it is checked automatically, and a breaking change cannot ship by accident. Changes are listed in the [Changelog](#description/changelog).

### Client libraries

There is no official SDK yet. Generate a client from the OpenAPI document with any OpenAPI 3.1 generator, such as `openapi-generator`, `openapi-typescript` or `openapi-python-client`.
