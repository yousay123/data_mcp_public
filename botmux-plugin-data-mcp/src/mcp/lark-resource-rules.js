// Provider security metadata, not a business/data/visualization protocol.
// Verified against official larksuite/cli v1.0.69, commit 4e44e51beff0:
// shortcuts/base/{base_ops,table_ops,field_ops,record_ops}.go.
// Unknown providers/actions remain denied; do not infer creation from Risk.
export const LARK_RESOURCE_RULES = Object.freeze([
  Object.freeze({
    kind: 'lark-base-v3', revision: 'cli-1.0.69-4e44e51-policy1', command: 'base/+base-create', method: 'POST', collection: '/open-apis/base/v3/bases',
    responseIds: Object.freeze(['base_token', 'app_token']),
    within(method, segments) {
      if (segments[0] !== 'tables') return false;
      if (segments.length === 1) return ['GET', 'POST'].includes(method);
      if (segments.length === 2) return ['GET', 'PATCH', 'DELETE'].includes(method);
      if (!['fields', 'records', 'views'].includes(segments[2])) return false;
      if (segments.length === 3) return ['GET', 'POST'].includes(method);
      if (segments.length !== 4) return false;
      if (segments[2] === 'records' && ['batch_create', 'batch_update', 'batch_delete'].includes(segments[3])) return method === 'POST';
      return ['GET', 'PATCH', 'DELETE'].includes(method);
    },
  }),
]);
