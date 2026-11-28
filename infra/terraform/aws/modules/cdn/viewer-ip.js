// Issue #239: tells the API who the visitor is. API Gateway only sees a shared CloudFront edge address, so per-IP
// rate limits and PIN lockouts need the viewer address from here. Any x-viewer-ip the visitor sent is overwritten.
// Issue #231: answers the CORS preflight of /v1/public/* (API Gateway has no OPTIONS routes). It allows GET and HEAD
// only, so a browser never sends a cross-origin public write; the API adds Access-Control-Allow-Origin to public GETs.
// Every other OPTIONS goes to the API unchanged, so authenticated routes get no CORS headers.
function handler(event) {
  var request = event.request;
  if (request.method === 'OPTIONS' && request.uri.indexOf('/v1/public/') === 0) {
    return {
      statusCode: 204,
      statusDescription: 'No Content',
      headers: {
        'access-control-allow-origin': { value: '*' },
        'access-control-allow-methods': { value: 'GET, HEAD, OPTIONS' },
        'access-control-allow-headers': { value: '*' },
        'access-control-max-age': { value: '86400' }
      }
    };
  }
  request.headers['x-viewer-ip'] = { value: event.viewer.ip };
  return request;
}
