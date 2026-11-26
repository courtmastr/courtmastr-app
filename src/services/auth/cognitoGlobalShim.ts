// amazon-cognito-identity-js bundles buffer@4, which reads the Node `global` at import time. Imported before the
// SDK so the browser bundle has one.
const scope = globalThis as typeof globalThis & { global?: typeof globalThis };
if (typeof scope.global === 'undefined') scope.global = globalThis;

export {};
