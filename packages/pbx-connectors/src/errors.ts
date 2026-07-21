export class UnsafeDialTargetError extends Error {
  public readonly code = 'UNSAFE_DIAL_TARGET' as const;

  public constructor(message: string) {
    super(message);
    this.name = 'UnsafeDialTargetError';
  }
}

export class ConnectorTenantMismatchError extends Error {
  public readonly code = 'CONNECTOR_TENANT_MISMATCH' as const;

  public constructor(
    public readonly expectedTenantId: string,
    public readonly actualTenantId: string,
  ) {
    super(`Connector tenant mismatch: expected ${expectedTenantId}`);
    this.name = 'ConnectorTenantMismatchError';
  }
}

export class ConnectorInvariantError extends Error {
  public readonly code = 'CONNECTOR_INVARIANT_VIOLATION' as const;

  public constructor(message: string) {
    super(message);
    this.name = 'ConnectorInvariantError';
  }
}

export class ConnectorNotImplementedError extends Error {
  public readonly code = 'CONNECTOR_NOT_IMPLEMENTED' as const;

  public constructor(
    public readonly connectorType: string,
    public readonly operation: string,
  ) {
    super(`${connectorType} connector does not implement ${operation}`);
    this.name = 'ConnectorNotImplementedError';
  }
}
