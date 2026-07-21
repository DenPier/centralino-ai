import { UnsafeDialTargetError } from './errors.js';
import type { AppliedCallerIdentity, CallerIdentity, CallerIdPolicy } from './types.js';

const CALLER_NUMBER_PATTERN = /^\+?[0-9]{1,20}$/;
const MAX_DISPLAY_NAME_LENGTH = 80;

function validateDisplayName(displayName: string): string {
  if (
    displayName.length === 0 ||
    displayName.length > MAX_DISPLAY_NAME_LENGTH ||
    /[\u0000-\u001f\u007f"\\]/u.test(displayName)
  ) {
    throw new UnsafeDialTargetError('Caller display name contains unsafe SIP header characters');
  }
  return displayName;
}

export function validateCallerIdentity(identity: CallerIdentity): CallerIdentity {
  if (!CALLER_NUMBER_PATTERN.test(identity.number)) {
    throw new UnsafeDialTargetError('Caller number must be a valid, bounded telephone identity');
  }

  return {
    number: identity.number,
    ...(identity.displayName === undefined
      ? {}
      : { displayName: validateDisplayName(identity.displayName) }),
  };
}

/** Produces structured values; the SIP transport remains responsible for correct serialization. */
export function applyCallerIdPolicy(
  inboundIdentity: CallerIdentity,
  policy: CallerIdPolicy,
): AppliedCallerIdentity {
  if (policy.mode === 'anonymous') {
    const displayName =
      policy.displayName === undefined ? 'Anonymous' : validateDisplayName(policy.displayName);
    return {
      from: { number: 'anonymous', displayName },
      privacy: true,
    };
  }

  const selectedIdentity = validateCallerIdentity(
    policy.mode === 'fixed' ? policy.identity : inboundIdentity,
  );
  return {
    from: selectedIdentity,
    ...(policy.sendPAssertedIdentity === true ? { pAssertedIdentity: selectedIdentity } : {}),
    ...(policy.sendRemotePartyId === true ? { remotePartyId: selectedIdentity } : {}),
    privacy: false,
  };
}
