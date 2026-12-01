/*
 * The portal's registration and login pages: where the landing page's "Register" and "Login" buttons lead (and what
 * {register_url} / {login_url} in its FAQ answers become) while Manage → CMS leaves them empty. PORTAL_REGISTER_URL and
 * PORTAL_LOGIN_URL, else PORTAL_URL + /register and + /login, so each server leads to its own portal. Pure: tests call
 * it with any value.
 */
export interface PortalLinkSettings {
  PORTAL_URL: string;
  PORTAL_REGISTER_URL?: string;
  PORTAL_LOGIN_URL?: string;
}

export interface PortalLinks {
  register_url: string;
  login_url: string;
}

export function portalLinks(s: PortalLinkSettings): PortalLinks {
  const portal = s.PORTAL_URL.trim().replace(/\/+$/, '');
  return {
    register_url: s.PORTAL_REGISTER_URL ?? `${portal}/register`,
    login_url: s.PORTAL_LOGIN_URL ?? `${portal}/login`,
  };
}
