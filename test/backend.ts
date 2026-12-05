import type { IncomingMessage, ServerResponse } from 'node:http';

/** A game document as the Backend serves it: the bytes, and the revision a write names back. */
export function sendState(res: ServerResponse, snapshot: string, revision: number): void {
  res.setHeader('content-type', 'application/octet-stream');
  res.setHeader('x-naucto-revision', String(revision));
  res.setHeader('x-naucto-updated-at', new Date(0).toISOString());
  res.end(Buffer.from(snapshot, 'base64'));
}

/** A write as the Backend reads it: the revision, and each document sent as a file, as base64. */
export async function readWrite(req: IncomingMessage): Promise<{ revision: number; draft: string; base?: string }> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
  const form = await new Request('http://backend', { method: 'POST', headers: { 'content-type': String(req.headers['content-type']) }, body: Buffer.concat(chunks) }).formData();
  const file = async (name: string): Promise<string | undefined> => {
    const value = form.get(name);
    return value instanceof Blob ? Buffer.from(await value.arrayBuffer()).toString('base64') : undefined;
  };
  const draft = await file('draft');
  if (draft === undefined) throw new Error('A write without its draft');
  const base = await file('base');
  return { revision: Number(form.get('revision')), draft, ...(base === undefined ? {} : { base }) };
}
