import { createHash } from 'node:crypto';

// Task-local inference history only. Never rewrite tool arguments, saved files,
// assistant observations or unknown content formats. Failed requests can retry
// the original image; only a completed response establishes prior viewing.
export function createImageHistory() {
  const viewed = new Set();
  return {
    prepare(payload) {
      const pending = new Set();
      const parts = content => !Array.isArray(content) ? content : content.map(part => {
        const image = part?.type === 'input_image'
          ? part.image_url || part.file_id
          : part?.type === 'image_url' ? part.image_url?.url : undefined;
        if (typeof image !== 'string' || !image) return part;
        const key = createHash('sha256').update(image).digest('hex');
        if (!viewed.has(key)) { pending.add(key); return part; }
        return { type: part.type === 'input_image' ? 'input_text' : 'text',
          text: '已查看此图片；请沿用对话中保留的观察结论。' };
      });
      const next = { ...payload };
      if (Array.isArray(payload?.input)) next.input = payload.input.map(item => {
        if (item?.type === 'function_call_output') return { ...item, output: parts(item.output) };
        if (item?.type === 'message' || item?.type === undefined && typeof item?.role === 'string') {
          return { ...item, content: parts(item.content) };
        }
        return item;
      });
      if (Array.isArray(payload?.messages)) next.messages = payload.messages.map(message =>
        message && typeof message === 'object' ? { ...message, content: parts(message.content) } : message);
      return { payload: next, completed: () => { for (const key of pending) viewed.add(key); } };
    },
  };
}
