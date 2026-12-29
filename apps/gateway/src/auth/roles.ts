export type UserRole = "viewer" | "operator" | "admin";

export const USER_ROLES: readonly UserRole[] = ["viewer", "operator", "admin"];

export const ROLE_RANK: Record<UserRole, number> = {
  viewer: 1,
  operator: 2,
  admin: 3,
};

export function isUserRole(value: unknown): value is UserRole {
  return value === "viewer" || value === "operator" || value === "admin";
}

export function roleAtLeast(role: UserRole, minimum: UserRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}
