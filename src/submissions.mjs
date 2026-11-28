// Delivery receipts survive a page reload between saving Markdown and receiving
// the Send response. A receipt is never an instruction to send again.
import fs from 'node:fs';
import path from 'node:path';
import { SourceError } from './markdown.mjs';

export function createSubmissions(directory, describeError) {
  fs.mkdirSync(directory, { recursive: true });
  const pending = new Map();
  const file = (id) => {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id || '')) throw new SourceError('Invalid submission ID');
    return path.join(directory, `${id}.json`);
  };
  const write = (id, data) => {
    const target = file(id);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
  };
  return {
    async run(id, slug, task) {
      if (fs.existsSync(file(id))) throw new SourceError('This Send was already submitted; check its delivery status');
      write(id, { slug, status: 'pending' });
      const promise = Promise.resolve().then(task).then((result) => {
        write(id, { slug, status: 'complete', result });
        return result;
      }, (error) => {
        write(id, { slug, status: 'failed', failure: describeError(error) });
        throw error;
      });
      pending.set(id, promise);
      try { return await promise; } finally { pending.delete(id); }
    },
    async read(id, slug) {
      await pending.get(id)?.catch(() => undefined);
      const target = file(id);
      if (!fs.existsSync(target)) return { status: 'unknown' };
      const receipt = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (receipt.slug !== slug) throw new SourceError('Submission belongs to another post');
      return receipt;
    },
  };
}
