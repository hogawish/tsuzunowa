export type SpaceInvitation = {
  email: string;
  role: 'viewer' | 'editor';
  expiresAt: string;
};

export type SpaceInvitationInput = {
  type: 'space.invitation';
  userId: string;
  spaceId: string;
} & (
  | { action: 'list' }
  | {
      action: 'invite';
      email: string;
      role: SpaceInvitation['role'];
      /** Adds a registered person as a guest at once, without a link. */
      direct?: boolean;
    }
  | { action: 'cancel'; email: string }
);

export type SpaceInvitationOutput =
  | { action: 'list'; invitations: SpaceInvitation[] }
  | { action: 'invite'; token?: string }
  | { action: 'cancel' };

export type SpaceInvitationAcceptInput = {
  type: 'space.invitation.accept';
  accountId: string;
  token: string;
  server: string;
};

export type SpaceInvitationAcceptOutput = {
  workspaceId: string;
  spaceId: string;
  userId: string;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'space.invitation': {
      input: SpaceInvitationInput;
      output: SpaceInvitationOutput;
    };
    'space.invitation.accept': {
      input: SpaceInvitationAcceptInput;
      output: SpaceInvitationAcceptOutput;
    };
  }
}
