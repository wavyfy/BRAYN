/**
 * Which pages the backend lets a role open, used only to hide links that would end in 403. Mirrors the controller
 * guards (not doc28's wider matrix); the backend stays the enforcement point. An unknown role gets nothing.
 */
const CUSTOMER_ROLES = ['owner', 'admin'];
const AUTOMATION_ROLES = ['owner', 'admin', 'marketing', 'analyst'];

export const canViewCustomers = (role: string | undefined) => CUSTOMER_ROLES.includes(role ?? '');
export const canViewAutomations = (role: string | undefined) => AUTOMATION_ROLES.includes(role ?? '');
