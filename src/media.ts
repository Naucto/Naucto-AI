import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ArtifactStore } from './artifacts.js';
import type { ProjectSession } from './session.js';
import type { Register } from './tools/shared.js';

const media = new ArtifactStore<Buffer>({ maxEntries: 32, maxBytes: 32 * 1024 * 1024 });
const mime = { wav: 'audio/wav', mp4: 'video/mp4', png: 'image/png', gif: 'image/gif', json: 'application/json' };
const isMedia = (ext: unknown): ext is keyof typeof mime => typeof ext === 'string' && Object.hasOwn(mime, ext);

export function previewLink(session: Pick<ProjectSession, 'scope'>, revision: number, ext: keyof typeof mime, bytes: Buffer) {
  const id = media.put(session.scope, revision, ext, bytes);
  return {
    type: 'resource_link' as const, uri: `naucto://media/${ext}/${id}`, name: `preview.${ext}`,
    size: bytes.length, mimeType: mime[ext],
  };
}

/** A link never grants access by itself. Each read checks the selected project and revision. */
export const mediaResources: Register = (server, session) => {
  const template = new ResourceTemplate('naucto://media/{ext}/{id}', { list: undefined });
  server.registerResource('preview', template, { description: 'Temporary game previews and simulation reports' }, async (uri, { ext, id }) => {
    if (!isMedia(ext) || typeof id !== 'string') throw new Error('Invalid preview');
    const { revision } = await session.save();
    const data = media.get(session.scope, revision, id, ext);
    return { contents: [{ uri: uri.href, mimeType: mime[ext], blob: data.toString('base64') }] };
  });
};
