/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_WS_URL?: string;
  readonly VITE_BACKEND?: string;
  readonly VITE_APP_VERSION?: string;
  readonly VITE_DEV_AUTH_BASE_URL?: string;
  readonly VITE_ALLOW_DEV_AUTH?: string;
  readonly VITE_COGNITO_USER_POOL_ID?: string;
  readonly VITE_COGNITO_CLIENT_ID?: string;
  readonly VITE_COGNITO_DOMAIN?: string;
  readonly VITE_COGNITO_REDIRECT_URI?: string;
  readonly VITE_PUBLIC_WEB_ORIGIN?: string;
  readonly VITE_APNS_SANDBOX?: string;
}
