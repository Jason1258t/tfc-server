import { HttpError } from './util.mjs';

const safeDecode = (part = '') => {
  try {
    return decodeURIComponent(part);
  } catch {
    // Leave malformed non-attachment routes to their existing handler.
    return '';
  }
};

/** Exact mutation routes; metadata, content, SSE and preflight keep their existing authentication. */
export function isAttachmentWrite(method, parts) {
  const [scope, rawCollection, rawId, rawAction] = parts;
  const collection = safeDecode(rawCollection);
  const id = safeDecode(rawId);
  const action = safeDecode(rawAction);
  if (scope === 'files') {
    return (
      (method === 'POST' && parts.length === 1) || (method === 'DELETE' && parts.length === 2 && Boolean(collection))
    );
  }
  if (scope !== 'dev') return false;
  return (
    (method === 'POST' && collection === 'tasks' && Boolean(id) && action === 'files' && parts.length === 4) ||
    (method === 'DELETE' && collection === 'files' && Boolean(id) && parts.length === 3)
  );
}

/** authorize() is the existing verified Firebase/App Check or pack-key boundary, not a token decoder. */
export async function authorizeAttachmentRequest(method, parts, authorize) {
  const who = await authorize();
  if (!isAttachmentWrite(method, parts)) return who;
  const permittedRole = who?.role === 'player' || who?.role === 'admin';
  const permitted = permittedRole && (who.via === 'key' || (who.via === 'site' && who.player === true));
  if (!permitted) throw new HttpError(403, 'Записывать вложения может только игрок или администратор');
  return who;
}
