import { randomUUID } from 'node:crypto';
import { ResourceOperationScope } from './resource-operation-scope.js';
import { readRegisteredResourceCheckpoint } from './registered-resource-checkpoint.js';

// Host state, never a model-selected mode. A continuation must not acquire a
// fresh write opportunity after an earlier task lost its external outcome.
export function resultExternalToolPolicy(store, identity, revision, { recover = false } = {}) {
  const leaseId = randomUUID();
  const state = store.effectState(identity, revision);
  const legacyUnknown = state === undefined && store.legacyExternalEffectsUnknown(identity, revision, { strict: recover });
  if (legacyUnknown) store.claimExternalEffects(identity, revision, 'legacy-unresolved');
  const blocked = state?.pending === true || legacyUnknown;
  let possibleEffects = false;
  return {
    blocked,
    privateResourceContext(execute) {
      const actor = execute?.resourceActor;
      if (actor?.mode !== 'bot') return undefined;
      try {
        const checkpoint = readRegisteredResourceCheckpoint({store, identity, revision, actor});
        return {targets: checkpoint.targets, url: checkpoint.resourceUrl};
      } catch { return undefined; } // Not a write grant; the transport checks independently.
    },
    wrap(execute) {
      if (typeof execute !== 'function') return undefined;
      if (blocked && typeof execute.readOnly !== 'function' && typeof execute.resourceScoped !== 'function') return undefined;
      if (blocked) return async invocation => {
        // An unresolved write must not prevent trusted read-only diagnosis.
        // This is an executor-enforced restriction, never a model claim. Do
        // not claim or settle any lease here, including the older unknown.
        store.assertMetadataVersion(identity, revision);
        const assertResultAuthority = () => store.assertMetadataVersion(identity, revision);
        const options = { ...invocation, readOnly: true, assertResultAuthority };
        if (typeof execute.resourceScoped === 'function') return execute.resourceScoped({ ...options,
          resultRevision: { ...revision }, createResourceScope: scopeOptions => new ResourceOperationScope({ ...scopeOptions, store, identity, revision }),
        });
        return execute.readOnly(options);
      };
      return async invocation => {
        // Persist before dispatch. A crash, cancellation or new task cannot
        // turn a possibly executed write into an unattempted operation.
        store.claimExternalEffects(identity, revision, leaseId);
        const result = await execute({ ...invocation, assertResultAuthority: () => store.assertMetadataVersion(identity, revision) });
        possibleEffects ||= result?.effectsPossible !== false;
        if (!possibleEffects) store.settleExternalEffects(identity, revision, leaseId);
        return result;
      };
    },
    complete() {
      // Only this task may settle its own lease, and only after the native
      // queue has drained with confirmed outcomes. Local recovery keeps an
      // older unresolved lease, even when its local artifacts succeeded.
      store.assertMetadataVersion(identity, revision);
      if (blocked) return true;
      try { return store.settleExternalEffects(identity, revision, leaseId); }
      catch (error) {
        if (error.message === 'result_agent_external_tool_outcome_unknown') return true;
        throw error;
      }
    },
  };
}
