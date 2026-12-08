# Scalar API Reference (vendored)

The renderer of the API docs site (`/developers/`), built by `scripts/api/docs-site.mjs`.

- Package: `@scalar/api-reference` **1.87.1**, file `dist/browser/standalone.js`. MIT licence (`LICENSE`, `THIRD_PARTY_NOTICES`).
- Why vendored: the site CSP is `script-src 'self'`, so no CDN script can load. One prebuilt file keeps the 240-package
  npm tree of the library out of every `npm ci`.
- The build copies it to `dist/developers/scalar-<version>.js` (versioned name, so it can be cached as immutable) and
  drops the `sourceMappingURL` line.

Update:

```bash
v=1.87.1   # new version
tmp="$(mktemp -d)" && (cd "$tmp" && npm pack "@scalar/api-reference@$v" && tar xzf scalar-api-reference-*.tgz)
cp "$tmp/package/dist/browser/standalone.js" "$tmp/package/LICENSE" "$tmp/package/THIRD_PARTY_NOTICES" vendor/scalar-api-reference/
# then set SCALAR_VERSION in scripts/api/docs-site.mjs and the version above, run `npm run api:docs`, check the site
```
