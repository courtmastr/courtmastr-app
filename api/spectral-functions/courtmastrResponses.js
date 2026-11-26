// ADR-001 4.2 rule 2: every operation has a `429` and a `default` problem response (application/problem+json).
// Options: required (status keys), mediaType (default application/problem+json).
import { deref, isObject } from './lib.js';

export default (responses, options, context) => {
  const doc = context.document.data;
  const mediaType = options.mediaType ?? 'application/problem+json';
  const results = [];
  for (const status of options.required ?? ['429', 'default']) {
    const response = isObject(responses) ? deref(doc, responses[status]) : undefined;
    if (!isObject(response)) {
      results.push({ message: `Operation must declare a "${status}" response.`, path: [...context.path] });
    } else if (!isObject(response.content) || !isObject(response.content[mediaType])) {
      results.push({ message: `The "${status}" response must be ${mediaType}.`, path: [...context.path, status] });
    }
  }
  return results;
};
