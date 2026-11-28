import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ProjectRole } from '@wangke/contracts/projects';
import { ProjectError } from './files.js';
import { ProjectRepository } from './repository.js';
import { uploadedImageMime } from '../cloud/image.js';
import { imageFileName, safeFileName } from '../cloud/file-names.js';
import { journaledResourceCommand } from '../realtime/resource-workflows.js';
import { assertProjectWriteGeneration, commitProjectWrite, projectWriteGenerationMatches } from './write-generation.js';
import type { ResourceCommand } from '@wangke/contracts/resources';

export function registerProjectRoutes(app: FastifyInstance, deps: {
  projects: ProjectRepository;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => { id: string } | null;
  checkOrigin: (request: FastifyRequest, reply: FastifyReply) => boolean;
  stopProject: (id: string) => void;
  maxFileBytes: number;
}) {
  const { projects } = deps;
  const { store } = projects;
  const activeUploads = new Set<string>();
  const auth = (request: FastifyRequest, reply: FastifyReply) => {
    if (!['GET', 'HEAD'].includes(request.method) && !deps.checkOrigin(request, reply)) return null;
    return deps.requireAuth(request, reply);
  };
  const write = <T>(request: FastifyRequest, run: () => T) => commitProjectWrite(store, request.headers['x-wangke-data-epoch'], run);
  const audit = (owner: string, action: string, projectId: string) => {
    projects.store.db.prepare('INSERT INTO cloud_audit(owner_id,action,detail,created_at) VALUES(?,?,?,?)').run(owner, action, JSON.stringify({ projectId }), new Date().toISOString());
  };
  // Path-based access on macOS is a development fallback. Linux uses openat-like
  // descriptor walks; on macOS don't let sandbox commands race file access.
  const readable = (owner: string, id: string) => {
    projects.get(owner, id);
    if (process.platform !== 'linux') projects.assertNoExecution(id);
  };
  const writable = (owner: string, id: string) => { projects.writable(owner, id); projects.assertNoExecution(id); };
  type Location = { Params: { id: string }; Querystring: { path?: string; operationId?: string } };

  app.get('/api/v1/projects', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    return { projects: projects.list(user.id) };
  });
  app.post<{ Body: { name?: unknown; agentId?: string } }>('/api/v1/projects', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    const result = write(request, () => {
      const project = projects.create(user.id, request.body?.name, request.body?.agentId ?? '');
      audit(user.id, 'project.created', project.id);
      return project;
    });
    return reply.code(201).send(result);
  });
  app.get<{ Params: { id: string } }>('/api/v1/projects/:id', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    return projects.get(user.id, request.params.id);
  });
  app.patch<{ Params: { id: string }; Body: { name?: unknown; instructions?: unknown; archived?: unknown; policy?: unknown } }>('/api/v1/projects/:id', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    return write(request, () => {
      const body = request.body;
      if (!body || typeof body !== 'object' || Object.keys(body).some(k => !['name', 'instructions', 'archived', 'policy'].includes(k))) throw new ProjectError('invalid_project');
      const previous = projects.get(user.id, request.params.id);
      const result = projects.update(user.id, request.params.id, body);
      if ((!previous.archived && result.archived) || result.instructions !== previous.instructions || result.policy.shell !== previous.policy.shell || result.policy.network !== previous.policy.network) deps.stopProject(result.id);
      audit(user.id, 'project.updated', result.id);
      return result;
    });
  });
  app.put<{ Params: { id: string; agentId: string }; Body: { role: ProjectRole | null } }>('/api/v1/projects/:id/agents/:agentId', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    return write(request, () => {
      const result = projects.grant(user.id, request.params.id, request.params.agentId, request.body?.role);
      deps.stopProject(result.id);
      audit(user.id, 'project.grant.updated', result.id);
      return result;
    });
  });
  app.get<Location>('/api/v1/projects/:id/files', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    readable(user.id, request.params.id);
    return { files: projects.files.list(request.params.id, request.query.path ?? '') };
  });
  app.get<Location>('/api/v1/projects/:id/text', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    readable(user.id, request.params.id);
    return projects.files.read(request.params.id, request.query.path ?? '');
  });
  app.get<Location>('/api/v1/projects/:id/download', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    readable(user.id, request.params.id);
    const filename = request.query.path ?? '';
    const file = projects.files.open(request.params.id, filename);
    reply.type('application/octet-stream').header('content-length', file.size)
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filename))}`);
    return reply.send(fs.createReadStream('', { fd: file.fd, autoClose: true }));
  });
  app.put<Location & { Body: { text: string; expectedRevision: string | null } }>('/api/v1/projects/:id/text', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    return write(request, () => {
      writable(user.id, request.params.id);
      const result = projects.files.write(request.params.id, request.query.path ?? '', request.body?.text, request.body?.expectedRevision);
      audit(user.id, 'project.file.written', request.params.id);
      return result;
    });
  });
  app.post<Location>('/api/v1/projects/:id/directories', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    write(request, () => {
      writable(user.id, request.params.id);
      projects.files.mkdir(request.params.id, request.query.path ?? '');
    });
    return reply.code(201).send({ created: true });
  });
  app.delete<Location & { Querystring: { path?: string; revision?: string } }>('/api/v1/projects/:id/files', async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    write(request, () => {
      writable(user.id, request.params.id);
      projects.files.remove(request.params.id, request.query.path ?? '', request.query.revision ?? '');
      audit(user.id, 'project.file.removed', request.params.id);
    });
    return { deleted: true };
  });
  app.post<Location>('/api/v1/projects/:id/uploads', {
    onRequest: async (request, reply) => {
      const user = auth(request, reply); if (!user) return;
      assertProjectWriteGeneration(store, request.headers['x-wangke-data-epoch']);
      writable(user.id, request.params.id);
    },
  }, async (request, reply) => {
    const user = auth(request, reply); if (!user) return;
    const { db } = store;
    const epoch = request.headers['x-wangke-data-epoch'];
    const admit = () => assertProjectWriteGeneration(store, epoch);
    admit();
    const operationId = request.query.operationId;
    if (!operationId || !/^[a-zA-Z0-9_-]{16,100}$/.test(operationId)) throw new ProjectError('resource_upload_admission_required');
    const receipt = db.prepare('SELECT digest,status,result FROM client_commands WHERE owner_id=? AND operation_id=?').get(user.id, operationId) as { digest: string; status: string; result: string } | undefined;
    if (!receipt) throw new ProjectError('resource_upload_admission_required');
    const admitted = JSON.parse(receipt.result);
    if (receipt.status === 'completed') {
      if (admitted.kind !== 'resourceUpload' || admitted.projectId !== request.params.id) throw new ProjectError('resource_upload_scope_denied', 403);
      request.raw.resume();
      return reply.send(admitted);
    }
    if (receipt.status === 'failed') throw new ProjectError('resource_upload_rejected', 409);
    const operation = admitted.operation as Extract<import('@wangke/contracts/resources').ResourceOperation, { kind: 'upload' }>;
    if (operation?.kind !== 'upload' || operation.projectId !== request.params.id) throw new ProjectError('resource_upload_scope_denied', 403);
    const command = admitted.command as ResourceCommand | undefined;
    if (!command || command.epoch !== epoch) throw new ProjectError('records_generation_changed', 409);
    // Receive leases are released on stream failure or process recovery. No
    // public file changes until validated bytes enter the journaled commit.
    const uploadKey = `${user.id}:${operationId}`;
    if (activeUploads.has(uploadKey) || admitted.phase !== 'admitted') throw new ProjectError('resource_upload_in_progress', 409);
    const declared = request.headers['content-length'];
    if (!(request.body instanceof Readable) || (declared !== undefined && (!Number.isSafeInteger(Number(declared)) || Number(declared) > deps.maxFileBytes))) throw new ProjectError('file_too_large_or_invalid', 413);
    // Stage outside all sandbox mounts. Commit only after the stream is complete
    // and after checking archive state and active tasks again.
    const staging = path.join(path.dirname(projects.files.root), '.project-uploads');
    const temporary = path.join(staging, crypto.randomUUID());
    const receiving = JSON.stringify({ ...admitted, phase: 'receiving' });
    const claimed = write(request, () => {
      writable(user.id, request.params.id);
      return db.prepare("UPDATE client_commands SET result=? WHERE owner_id=? AND operation_id=? AND status='pending' AND digest=? AND result=?")
        .run(receiving, user.id, operationId, receipt.digest, receipt.result);
    });
    if (!claimed.changes) throw new ProjectError('resource_upload_in_progress', 409);
    activeUploads.add(uploadKey);
    let size = 0;
    const hash = crypto.createHash('sha256');
    try {
      fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
      await pipeline(request.body, new Transform({ transform(chunk, _encoding, callback) {
        size += chunk.length;
        hash.update(chunk);
        callback(size > deps.maxFileBytes ? new ProjectError('file_too_large_or_invalid', 413) : null, chunk);
      } }), fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      admit();
      if (declared !== undefined && Number(declared) !== size) throw new ProjectError('file_too_large_or_invalid', 413);
      if (size !== operation.size || hash.digest('hex') !== operation.sha256) throw new ProjectError('resource_upload_content_mismatch');
      const requested = operation.path;
      if (!requested || requested.endsWith('/')) throw new ProjectError('invalid_project_path');
      const split = requested.lastIndexOf('/') + 1, leaf = requested.slice(split);
      const mime = await uploadedImageMime(temporary, leaf, 'application/octet-stream');
      const filename = requested.slice(0, split) + (mime ? imageFileName(leaf, mime, '图片') : safeFileName(leaf));
      const result = { kind: 'resourceUpload', projectId: request.params.id, path: filename, size, sha256: operation.sha256 };
      journaledResourceCommand({ projects }, user.id, command, receipt.digest, '', () => {
        writable(user.id, request.params.id);
        projects.files.installUpload(request.params.id, filename, temporary);
        audit(user.id, 'resource.upload.committed', request.params.id);
        return result;
      }, admit);
      return reply.code(201).send(result);
    } catch (error) {
      if (error instanceof ProjectError && ['resource_upload_content_mismatch', 'file_too_large_or_invalid', 'invalid_project_path'].includes(error.code)) {
        write(request, () => db.prepare("UPDATE client_commands SET status='failed',error=? WHERE owner_id=? AND operation_id=? AND status='pending' AND digest=? AND result=?")
          .run(error.code, user.id, operationId, receipt.digest, receiving));
      } else {
        admit();
      }
      // The shared workflow has already recorded the outcome. Preserve the
      // REST conflict semantics without translating an unknown outcome to success.
      if (error instanceof RemoteError) {
        if (error.code === 'client/uncertain') throw new ProjectError('resource_upload_uncertain', 409);
        if (error.code === 'client/domain' && 'code' in error.details) {
          const { code } = error.details;
          if (code === 'project_file_exists' || code === 'project_archived' || code === 'project_trashed' || code === 'resource_retryable') throw new ProjectError(code, 409);
          if (code === 'project_not_found') throw new ProjectError(code, 404);
        }
      }
      throw error;
    } finally {
      activeUploads.delete(uploadKey);
      fs.rmSync(temporary, { force: true });
      db.transaction(() => {
        // Only the request's private temporary bytes can be removed after
        // rotation. A restored database may contain a different receive lease.
        if (!projectWriteGenerationMatches(store, epoch)) return;
        db.prepare(`UPDATE client_commands SET result=? WHERE owner_id=? AND operation_id=? AND status='pending' AND digest=? AND result=?
          AND NOT EXISTS (SELECT 1 FROM resource_workflows WHERE owner_id=? AND operation_id=?)`)
          .run(receipt.result, user.id, operationId, receipt.digest, receiving, user.id, operationId);
      }).immediate();
    }
  });
}
