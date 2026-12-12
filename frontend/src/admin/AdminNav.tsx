import { NavLink } from 'react-router';
import { useMe } from '../auth';

/** The Admin pages, above each one. Users only with local sign-in (OIDC_ENABLED=false). */
export function AdminNav() {
  const me = useMe();
  return (
    <nav className="admin-nav" aria-label="Admin pages">
      <ul>
        <li>
          <NavLink to="/admin/models">Models</NavLink>
        </li>
        <li>
          <NavLink to="/admin/properties">Properties</NavLink>
        </li>
        {me.signIn === 'local' && (
          <li>
            <NavLink to="/admin/users">Users</NavLink>
          </li>
        )}
        <li>
          <NavLink to="/admin/database">Database</NavLink>
        </li>
        <li>
          <NavLink to="/admin/branding">Branding</NavLink>
        </li>
        <li>
          <NavLink to="/admin/apps">Connected apps</NavLink>
        </li>
        <li>
          <NavLink to="/admin/logs">Logs</NavLink>
        </li>
      </ul>
    </nav>
  );
}
