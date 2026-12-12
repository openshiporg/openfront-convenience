/**
 * MCP OAuth settings for this repo: the only file in mcp-oauth/ that differs
 * between family members. No env vars of its own.
 */

/** Shown as "Connect ChatGPT to …"; null uses the request host. */
export async function siteDisplayName(_context: any): Promise<string | null> {
  return null
}

/** Whether people without an account may create one on the consent screen (must match User create access). */
export function allowAccountCreation(): boolean {
  // Convenience lets anyone create a storefront customer account (User create access), so the consent screen may too.
  return true
}

/** Staff are people whose role opens the dashboard. */
export function isStaffSession(session: any): boolean {
  if (session?.data?.isPlatformAdmin === true && session?.data?.platformAdminApprovedAt) return true
  return activeRoles(session).some((role: any) => role?.canAccessDashboard === true)
}

function activeRoles(session: any): any[] {
  const employees = Array.isArray(session?.data?.employees) ? session.data.employees : []
  return employees.filter((employee: any) => employee?.status === 'active' && employee?.role).map((employee: any) => employee.role)
}

export function roleLabel(session: any): string {
  return activeRoles(session)[0]?.name || (isStaffSession(session) ? 'Staff' : 'Customer')
}

/** What the consent screen says the app can do, before scopes narrow it. */
export function capabilityLines(session: any, canWrite: boolean): string[] {
  if (isStaffSession(session)) {
    return canWrite
      ? ['See and change everything your role allows in the dashboard', 'Nothing your role cannot already do']
      : ['See everything your role allows in the dashboard', 'No changes']
  }
  return canWrite
    ? ['See and update your own account', 'Nothing your account cannot already do']
    : ['See your own account', 'No changes']
}
