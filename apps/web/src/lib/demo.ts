/**
 * Public demo password shown on /login when NEXT_PUBLIC_DEMO_PASSWORD is set.
 * Leave the variable empty for self-hosted deployments so the panel stays off.
 */
export function demoPassword(): string | null {
  const value = process.env.NEXT_PUBLIC_DEMO_PASSWORD?.trim();
  if (!value || value.length < 12) return null;
  return value;
}
