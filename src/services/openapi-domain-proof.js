const proofSchema = {
  type: 'object',
  required: ['format', 'hostname', 'account', 'challenge', 'expires_at'],
  properties: {
    format: { const: 'dba-domain-proof/1' },
    hostname: { type: 'string', description: 'Exact hostname of this deployment.' },
    account: { type: 'string' },
    challenge: { type: 'string' },
    expires_at: { type: 'integer', description: 'Unix seconds.' }
  }
};

export function describeDomainProof(operation, path, method) {
  const publicRead = path.startsWith('/.well-known/');
  const content = { 'application/json': { schema: proofSchema } };
  operation.summary = publicRead
    ? 'Read public DBA domain proof'
    : { GET: 'Inspect DBA domain proof', PUT: 'Publish DBA domain proof', DELETE: 'Remove DBA domain proof' }[
        method
      ];
  operation.description = publicRead
    ? 'Serves the active proof without credentials, only on the exact configured origin. Proofs expire automatically.'
    : 'Requires the operator publishing key in X-DBA-Domain-Proof-Key, only on the exact configured origin. ' +
      'Proofs expire automatically. Remove a proof using its current ETag.';
  operation.security = publicRead ? [] : [{ DomainProofPublisher: [] }];
  if (!publicRead) operation['x-access'] = 'operator publishing key';
  operation.responses = {
    404: { description: 'Proof missing, expired, or origin unavailable.' },
    ...(!publicRead ? { 401: { description: 'Publishing key missing or invalid.' } } : {})
  };
  delete operation.parameters;
  if (method === 'DELETE') {
    operation.parameters = [
      {
        name: 'If-Match',
        in: 'header',
        required: true,
        schema: { type: 'string' },
        description: 'ETag of the proof to remove.'
      }
    ];
    operation.responses[204] = { description: 'Proof removed or already absent.' };
    operation.responses[412] = { description: 'A different proof is now published.' };
    operation.responses[428] = { description: 'A proof ETag is required.' };
  } else {
    operation.responses[200] = {
      description: 'The proof document.',
      headers: { ETag: { schema: { type: 'string' } } },
      content
    };
  }
  if (method === 'PUT') {
    operation.requestBody = { required: true, content };
    operation.responses[400] = { description: 'Invalid, expired or wrong-host proof.' };
  }
}
