import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ResourceFiles } from './resources.js';
import { ProjectError } from './files.js';
import { commitProjectWrite } from './write-generation.js';
import { sendPrivateFile } from '../cloud/file-response.js';
import type { ResourceFolderColor } from '@wangke/contracts/resources';

export function registerResourceRoutes(app: FastifyInstance, resources: ResourceFiles,
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => { id: string } | null,
  checkOrigin: (request: FastifyRequest, reply: FastifyReply) => boolean) {
  const write = <T>(request: FastifyRequest, run: () => T) => commitProjectWrite(resources.projects.store, request.headers['x-wangke-data-epoch'], run);
  app.get('/api/v1/resources/trash', async (request, reply) => {
    const user = requireAuth(request, reply); if (!user) return;
    return { projects: resources.trashList(user.id) };
  });
  for (const action of ['trash', 'restore', 'delete'] as const) {
    app.post<{ Params: { id: string } }>(`/api/v1/resources/folders/:id/${action}`, async (request, reply) => {
      if (!checkOrigin(request, reply)) return;
      const user = requireAuth(request, reply); if (!user) return;
      write(request, () => {
        if (action === 'trash') resources.trash(user.id, request.params.id);
        else if (action === 'restore') resources.restoreTrash(user.id, request.params.id);
        else resources.deleteTrash(user.id, request.params.id);
      });
      return { ok: true };
    });
  }
  app.get<{ Querystring: { projectId?: string; path?: string; archived?: string; cursor?: string; limit?: string } }>('/api/v1/resources', async (request, reply) => {
    const user = requireAuth(request, reply); if (!user) return;
    const limit = Number(request.query.limit);
    if (request.query.limit !== undefined && (!Number.isInteger(limit) || limit <= 0 || limit > 2000)) throw new ProjectError('invalid_resource_page');
    return request.query.cursor !== undefined || request.query.limit !== undefined
      ? resources.listPage(user.id, request.query.projectId, request.query.path ?? '', request.query.archived === 'true', request.query.cursor, limit || 500)
      : resources.list(user.id, request.query.projectId, request.query.path ?? '', request.query.archived === 'true');
  });
  app.post<{ Body: { name: string } }>('/api/v1/resources/folders', async (request, reply) => {
    if (!checkOrigin(request, reply)) return;
    const user = requireAuth(request, reply); if (!user) return;
    const result = write(request, () => {
      resources.migrate(user.id);
      // A folder exists independently of any Bot. Granting a Bot is optional.
      const project = resources.projects.create(user.id, request.body?.name);
      const { folderId } = resources.list(user.id, project.id);
      return { ...project, folderId };
    });
    return reply.code(201).send(result);
  });
  app.patch<{ Body: { projectId: string; path: string; color: ResourceFolderColor } }>('/api/v1/resources/folders/color', async (request, reply) => {
    if (!checkOrigin(request, reply)) return;
    const user = requireAuth(request, reply); if (!user) return;
    return write(request, () => {
      const body = request.body;
      if (!body || !['projectId', 'path', 'color'].every(key => typeof body[key as keyof typeof body] === 'string')) throw new ProjectError('invalid_resource_folder');
      return resources.setFolderColor(user.id, body.projectId, body.path, body.color);
    });
  });
  app.post<{ Body: { projectId: string; path: string; targetProjectId: string; target: string; revision: string } }>('/api/v1/resources/move', async (request, reply) => {
    if (!checkOrigin(request, reply)) return;
    const user = requireAuth(request, reply); if (!user) return;
    write(request, () => {
      const b = request.body;
      if (!b || !['projectId', 'path', 'targetProjectId', 'target', 'revision'].every(k => typeof b[k as keyof typeof b] === 'string')) throw new ProjectError('invalid_project_path');
      resources.move(user.id, b.projectId, b.path, b.targetProjectId, b.target, b.revision);
    });
    return { moved: true };
  });
  app.delete<{ Querystring: { projectId?: string; path?: string; revision?: string } }>('/api/v1/resources/file', async (request, reply) => {
    if (!checkOrigin(request, reply)) return;
    const user = requireAuth(request, reply); if (!user) return;
    write(request, () => {
      const { projectId, path: filename, revision } = request.query;
      if (![projectId, filename, revision].every(value => typeof value === 'string')) throw new ProjectError('invalid_project_path');
      resources.remove(user.id, projectId!, filename!, revision!);
    });
    return { deleted: true };
  });
  const readCourse = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const user = requireAuth(request, reply); if (!user) return;
    const file = resources.openCourse(user.id, request.params.id);
    return sendPrivateFile(request, reply, file, file.mimeType);
  };
  // Fastify's automatically generated HEAD route recalculates Content-Length
  // from its empty payload. An explicit route preserves the actual file size.
  app.head('/api/v1/resources/courses/:id', readCourse);
  app.get('/api/v1/resources/courses/:id', { exposeHeadRoute: false }, readCourse);
  app.post<{ Params: { id: string }; Body: { text: string; expected: string } }>('/api/v1/resources/courses/:id/text', async (request, reply) => {
    if (!checkOrigin(request, reply)) return;
    const user = requireAuth(request, reply); if (!user) return;
    return write(request, () => resources.saveText(user.id, request.params.id, request.body?.text, request.body?.expected));
  });
}
