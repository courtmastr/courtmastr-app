// The Cognito user pool trigger event fields these handlers read and write (a subset of aws-lambda's types, which are
// not an approved dependency). Attribute values are always strings in Cognito events ('true' / 'false' for booleans).

export type UserAttributes = Readonly<Record<string, string | undefined>>;

interface TriggerEventBase<Source extends string> {
  readonly version: string;
  readonly region: string;
  readonly userPoolId: string;
  readonly triggerSource: Source;
  /** The Cognito username: a UUID for email-alias pools, `Google_<id>` for a federated user. */
  readonly userName: string;
  readonly callerContext: { readonly awsSdkVersion: string; readonly clientId: string };
}

export interface PreSignUpEvent extends TriggerEventBase<'PreSignUp_SignUp' | 'PreSignUp_AdminCreateUser' | 'PreSignUp_ExternalProvider'> {
  readonly request: { readonly userAttributes: UserAttributes; readonly validationData?: UserAttributes; readonly clientMetadata?: UserAttributes };
  response: { autoConfirmUser: boolean; autoVerifyEmail: boolean; autoVerifyPhone: boolean };
}

export interface PostConfirmationEvent extends TriggerEventBase<'PostConfirmation_ConfirmSignUp' | 'PostConfirmation_ConfirmForgotPassword'> {
  readonly request: { readonly userAttributes: UserAttributes; readonly clientMetadata?: UserAttributes };
  response: Record<string, never>;
}

export interface UserMigrationEvent extends TriggerEventBase<'UserMigration_Authentication' | 'UserMigration_ForgotPassword'> {
  readonly request: { readonly password?: string; readonly validationData?: UserAttributes; readonly clientMetadata?: UserAttributes };
  response: {
    userAttributes?: Record<string, string>;
    finalUserStatus?: 'CONFIRMED' | 'RESET_REQUIRED';
    messageAction?: 'SUPPRESS' | 'RESEND';
    desiredDeliveryMediums?: ('EMAIL' | 'SMS')[];
    forceAliasCreation?: boolean;
  };
}

export const isTrue = (value: string | undefined): boolean => value === 'true';
