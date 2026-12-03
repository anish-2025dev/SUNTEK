/**
 * Additional authenticated data for encrypted columns: binds each ciphertext to its column and row,
 * so a ciphertext copied to another row or column fails to decrypt. Shared by every service that
 * writes or reads these columns.
 */
export const fieldAad = {
  identityEmail: (identityId: string) => `identity.identities.email:${identityId}`,
  identityPhone: (identityId: string) => `identity.identities.phone:${identityId}`,
  memberDisplayName: (membershipId: string) =>
    `umbrella.organization_memberships.display_name:${membershipId}`,
} as const;
