// CloudFront Function (cloudfront-js-2.0, viewer request) for the SPA behaviors: a path whose last segment has no
// file extension is an app route (/t/tnf, /tournaments/abc/bracket) and gets index.html. A function and not a
// distribution-wide custom error response, because that would also turn API and read-model 403/404s into index.html.
// The static partner API reference lives at /developers/ (index.html written by npm run api:docs).
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri === '/developers' || uri === '/developers/') {
    request.uri = '/developers/index.html';
    return request;
  }
  var lastSlash = uri.lastIndexOf('/');
  if (uri.indexOf('.', lastSlash) === -1) request.uri = '/index.html';
  return request;
}
