// Issue #239: tells the API who the visitor is. API Gateway only sees a shared CloudFront edge address, so per-IP
// rate limits and PIN lockouts need the viewer address from here. Any x-viewer-ip the visitor sent is overwritten.
function handler(event) {
  var request = event.request;
  request.headers['x-viewer-ip'] = { value: event.viewer.ip };
  return request;
}
