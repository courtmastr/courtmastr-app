// ADR-001 4.2 rule 2: every operation declares a non-empty `security`, except under /public/*, where it must be `[]`.
import { isObject, isPublicPath, operationLocation } from './lib.js';

export default (operation, _options, context) => {
  if (!isObject(operation)) return [];
  const { path } = operationLocation(context);
  const security = operation.security;

  if (!Array.isArray(security)) {
    return [{ message: 'Operation must declare its own `security` (do not rely on the document default).', path: [...context.path] }];
  }
  if (isPublicPath(path)) {
    return security.length === 0
      ? []
      : [{ message: 'Operations under /public/* must declare `security: []`.', path: [...context.path, 'security'] }];
  }
  if (security.length === 0) {
    return [{ message: '`security: []` is allowed only under /public/*.', path: [...context.path, 'security'] }];
  }
  const anonymous = security.findIndex((requirement) => !isObject(requirement) || Object.keys(requirement).length === 0);
  if (anonymous !== -1) {
    return [{ message: 'An empty security requirement (`{}`) makes the operation anonymous; allowed only under /public/*.', path: [...context.path, 'security', anonymous] }];
  }
  return [];
};
