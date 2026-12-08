## Testing on staging

Staging (`https://d29e0184zifyr7.cloudfront.net/v1`) runs the same code as production with test data.

- Name what you create with a `QA-` prefix. Use made-up names and `example.com` email addresses only.
- Staging data can be reset at any time. Don't rely on IDs staying the same between test rounds.
- Never point tests at production, and never use a production key on staging.
- **Test Request** on this page sends real requests to the environment you are viewing.
- Report an API bug with the method and path, the status code, the response's `code`, `detail` and `correlationId`, and the request body with secrets removed. Never include tokens, keys or PINs.
