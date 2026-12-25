import { roles, spaces, spacesForRoles, type MeResponse } from '@simplearchitecture/shared';
import type { FastifyPluginAsync } from 'fastify';
import type { SsoService } from '../auth/sso-service.js';

const meResponseSchema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    email: { type: ['string', 'null'] },
    roles: { type: 'array', items: { type: 'string', enum: [...roles] } },
    spaces: { type: 'array', items: { type: 'string', enum: [...spaces] } },
    signIn: { type: 'string', enum: ['oidc', 'local'] },
  },
  required: ['name', 'email', 'roles', 'spaces', 'signIn'],
  additionalProperties: false,
} as const;

/** The signed-in user: name, email, roles, the spaces those roles open, and how they signed in. */
export const meRoutes =
  (sso: SsoService): FastifyPluginAsync =>
  async (app) => {
    app.get<{ Reply: MeResponse }>(
      '/api/me',
      { config: { access: 'authenticated' }, schema: { response: { 200: meResponseSchema } } },
      async (request) => {
        // The guard guarantees a session; this keeps the handler safe on its own.
        const user = request.session?.user;
        if (!user) throw new Error('No session on an authenticated route');
        return {
          name: user.name,
          email: user.email,
          roles: user.roles,
          spaces: spacesForRoles(user.roles),
          signIn: (await sso.current()).method,
        };
      },
    );
  };
