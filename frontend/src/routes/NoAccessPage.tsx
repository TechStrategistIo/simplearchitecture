import { requiredRoleForSpace, type Space } from '@simplearchitecture/shared';
import { Link, useLocation } from 'react-router';
import { roleLabel, spaceLabels, useMe } from '../auth';
import { Icon } from '../icons';

/**
 * The same model page in the other of Viewing and Modelling, which share their addresses, when the
 * user has that space: a shared link to a view still leads to the view.
 */
function otherSpaceLink(
  pathname: string,
  search: string,
  allowed: readonly Space[],
): { space: Space; to: string } | undefined {
  const match = /^\/(viewing|modelling)(\/models\/.+)$/.exec(pathname);
  if (match === null) return undefined;
  const space = match[1] === 'viewing' ? 'modelling' : 'viewing';
  return allowed.includes(space) ? { space, to: `/${space}${match[2] ?? ''}${search}` } : undefined;
}

/**
 * Shown in place of a space the user can't use (e.g. a shared /admin link), or on the start
 * page when the user has no role at all. Loads no data.
 */
export function NoAccessPage({ space }: { space?: Space }) {
  const me = useMe();
  const role = roleLabel(me);
  const { pathname, search } = useLocation();
  const same = otherSpaceLink(pathname, search, me.spaces);
  const alternative = me.spaces[0];

  return (
    <main id="content" tabIndex={-1} className="app-message">
      <section className="message-card no-access">
        <Icon name="lock" />
        <h1>
          {space ? `You don't have access to ${spaceLabels[space]}` : "You don't have access yet"}
        </h1>
        {space ? (
          <p>
            {spaceLabels[space]} is for people with the {requiredRoleForSpace[space]} role.
            You&apos;re signed in as {me.name} ({role}).
          </p>
        ) : (
          <p>
            You&apos;re signed in as {me.name}, but you don&apos;t have a role in SimpleArchitecture
            yet.
          </p>
        )}
        <p>
          {space
            ? `Ask an administrator to give you the ${requiredRoleForSpace[space]} role if you need access.`
            : 'Ask an administrator to give you the Viewer, Modeller or Admin role.'}
        </p>
        {same ? (
          <Link className="btn primary" to={same.to}>
            Open in {spaceLabels[same.space]}
          </Link>
        ) : (
          alternative && (
            <Link className="btn primary" to={`/${alternative}`}>
              Go to {spaceLabels[alternative]}
            </Link>
          )
        )}
      </section>
    </main>
  );
}
