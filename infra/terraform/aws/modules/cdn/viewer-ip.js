// Issue #239: tells the API who the visitor is. API Gateway only sees a shared CloudFront edge address, so per-IP
// rate limits and PIN lockouts need the viewer address from here. Any x-viewer-ip the visitor sent is overwritten.
// Issue #231: answers the CORS preflight of /v1/public/* (API Gateway has no OPTIONS routes), for GET and HEAD only.
// A browser does not check POST against Access-Control-Allow-Methods, so the preflight of a public write must fail
// outright: it is answered only when the requested method is a read, and Content-Type is never an allowed header
// (the API takes JSON bodies only, and a JSON body always needs a preflight). The API adds Access-Control-Allow-Origin
// to public GETs. Every other OPTIONS goes to the API unchanged, so writes and authenticated routes get no CORS headers.
function handler(event) {
  var request = event.request;
  var asked = request.headers['access-control-request-method'];
  var read = asked && (asked.value === 'GET' || asked.value === 'HEAD');
  if (request.method === 'OPTIONS' && read && request.uri.indexOf('/v1/public/') === 0) {
    return {
      statusCode: 204,
      statusDescription: 'No Content',
      headers: {
        'access-control-allow-origin': { value: '*' },
        'access-control-allow-methods': { value: 'GET, HEAD, OPTIONS' },
        'access-control-allow-headers': { value: 'accept, accept-language, cache-control, if-none-match' },
        'access-control-max-age': { value: '86400' }
      }
    };
  }
  request.headers['x-viewer-ip'] = { value: event.viewer.ip };
  return request;
}
