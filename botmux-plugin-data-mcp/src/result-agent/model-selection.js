// CLI protocols need a local model label even when the service selects its model.
// This label is confined to the local bridge and is never an upstream default.
export function cliModel(config) {
  return config.model ?? 'result-service-default';
}

export function recordResponseModel(audit, model) {
  if (typeof model === 'string' && /^[A-Za-z0-9._:/-]{1,160}$/.test(model)) {
    audit.responseModel = model;
  }
}
