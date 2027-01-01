import { z } from 'zod/v4';

export enum ApiHeader {
  ClientType = 'colanode-client-type',
  ClientPlatform = 'colanode-client-platform',
  ClientVersion = 'colanode-client-version',
}

export enum ApiErrorCode {
  WorkspaceReadonly = 'workspace_readonly',
  AccountNotFound = 'account_not_found',
  DeviceNotFound = 'device_not_found',
  AccountMismatch = 'account_mismatch',
  AccountOtpInvalid = 'account_otp_invalid',
  AccountOtpTooManyAttempts = 'account_otp_too_many_attempts',
  AccountPendingVerification = 'account_pending_verification',
  AccountSuspended = 'account_suspended',
  ServerAwaitingSetup = 'server_awaiting_setup',
  SetupLinkInvalid = 'setup_link_invalid',
  /** This person can only sign in through the sign-in provider. */
  ProviderRequired = 'provider_required',
  ProviderSignInFailed = 'provider_sign_in_failed',
  AccountOnlyOwner = 'account_only_owner',
  EmailOrPasswordIncorrect = 'email_or_password_incorrect',
  CurrentPasswordIncorrect = 'current_password_incorrect',
  PasswordNotSet = 'password_not_set',
  GoogleAuthFailed = 'google_auth_failed',
  AccountCreationFailed = 'account_creation_failed',
  EmailAlreadyExists = 'email_already_exists',
  AvatarNotFound = 'avatar_not_found',
  AvatarDownloadFailed = 'avatar_download_failed',
  AvatarFileNotUploaded = 'avatar_file_not_uploaded',
  AvatarUploadFailed = 'avatar_upload_failed',
  WorkspaceNameRequired = 'workspace_name_required',
  WorkspaceDeleteNotAllowed = 'workspace_delete_not_allowed',
  WorkspaceNotFound = 'workspace_not_found',
  WorkspaceNoAccess = 'workspace_no_access',
  PersonalWorkspaceLimitReached = 'personal_workspace_limit_reached',
  WorkspaceUpdateNotAllowed = 'workspace_update_not_allowed',
  WorkspaceUpdateFailed = 'workspace_update_failed',
  FileNotFound = 'file_not_found',
  FileNoAccess = 'file_no_access',
  FileNotReady = 'file_not_ready',
  FileUnavailable = 'file_unavailable',
  FileDownloadNotAllowed = 'file_download_not_allowed',
  ServerStorageLow = 'server_storage_low',
  FileOwnerMismatch = 'file_owner_mismatch',
  FileAlreadyUploaded = 'file_already_uploaded',
  FileUploadInitFailed = 'file_upload_init_failed',
  FileUploadFailed = 'file_upload_failed',
  UserMaxFileSizeExceeded = 'user_max_file_size_exceeded',
  WorkspaceMaxFileSizeExceeded = 'workspace_max_file_size_exceeded',
  UserStorageLimitExceeded = 'user_storage_limit_exceeded',
  WorkspaceStorageLimitExceeded = 'workspace_storage_limit_exceeded',
  WorkspaceMismatch = 'workspace_mismatch',
  FileError = 'file_error',
  FileSizeMismatch = 'file_size_mismatch',
  FileMimeTypeMismatch = 'file_mime_type_mismatch',
  FileUploadCompleteFailed = 'file_upload_complete_failed',
  FileUploadNotFound = 'file_upload_not_found',
  UserEmailRequired = 'user_email_required',
  UserInviteNoAccess = 'user_invite_no_access',
  UserUpdateNoAccess = 'user_update_no_access',
  UserNotFound = 'user_not_found',
  TokenMissing = 'token_missing',
  TokenInvalid = 'token_invalid',
  SessionExpired = 'session_expired',
  RootNotFound = 'root_not_found',
  IpNotAllowed = 'ip_not_allowed',

  ValidationError = 'validation_error',
  TooManyRequests = 'too_many_requests',
  Unauthorized = 'unauthorized',
  Forbidden = 'forbidden',
  NotFound = 'not_found',
  BadRequest = 'bad_request',
  Unknown = 'unknown',
}

export const SESSION_EXPIRED_SOCKET_CODE = 4001;
export const IP_NOT_ALLOWED_SOCKET_CODE = 4003;

export const apiErrorOutputSchema = z.object({
  message: z.string(),
  code: z.enum(ApiErrorCode),
});

export type ApiErrorOutput = z.infer<typeof apiErrorOutputSchema>;
