/** @typedef {{ source: string, agent: string, kind: string, value: string }} NativeAgentSessionIdentity */

/**
 * @typedef {object} StrongPinIdentity
 * @property {"strong"} type
 * @property {string} source
 * @property {string} agent
 * @property {string} kind
 * @property {string} value
 */

/**
 * @typedef {object} WeakPinIdentity
 * @property {"weak"} type
 * @property {string} terminalId
 */

/** @typedef {StrongPinIdentity | WeakPinIdentity} PinIdentity */

/**
 * @typedef {object} Pin
 * @property {number} rank
 * @property {PinIdentity} identity
 */

/**
 * @typedef {object} PinState
 * @property {1} version
 * @property {Pin[]} pins
 */

/**
 * @typedef {object} LiveAgentSession
 * @property {string} [terminalId]
 * @property {NativeAgentSessionIdentity | null} [agentSession]
 */

/**
 * Create normalized version 1 Pin state.
 *
 * @param {Array<{ identity: PinIdentity }>} [pins]
 * @returns {PinState}
 */
export function createPinState(pins = []) {
  return {
    version: 1,
    pins: normalizePinRanks(pins),
  };
}

/**
 * Assign contiguous Pin Ranks while preserving the supplied array order.
 *
 * @param {Array<{ rank?: number, identity: PinIdentity }>} pins
 * @returns {Pin[]}
 */
export function normalizePinRanks(pins) {
  return pins.map((pin, rank) => ({
    rank,
    identity: structuredClone(pin.identity),
  }));
}

/**
 * Toggle the Pin bound to a live Agent Session, prepending a new Pin when none exists.
 *
 * @param {PinState} state
 * @param {LiveAgentSession} session
 * @returns {PinState}
 */
export function togglePin(state, session) {
  const identity = strongIdentityFrom(session.agentSession)
    ?? weakIdentityFrom(session.terminalId);
  if (identity === null) {
    throw new TypeError("An Agent Session identity or terminal ID is required");
  }

  const boundIndex = bindPins(state, [session])
    .findIndex((binding) => binding.session !== null);
  if (boundIndex !== -1) {
    return createPinState(state.pins.filter((_, index) => index !== boundIndex));
  }

  return createPinState([{ identity }, ...state.pins]);
}

/**
 * Bind Pins to the currently detected Agent Sessions without changing Pin order.
 * Missing sessions remain represented by a null live binding.
 *
 * @param {PinState} state
 * @param {LiveAgentSession[]} sessions
 * @returns {Array<{ pin: Pin, session: LiveAgentSession | null }>}
 */
export function bindPins(state, sessions) {
  const available = new Set(sessions);
  const bindings = state.pins.map((pin) => ({ pin, session: null }));

  for (const type of ["strong", "weak"]) {
    for (const binding of bindings) {
      if (binding.pin.identity.type !== type) {
        continue;
      }

      const session = sessions.find((candidate) => (
        available.has(candidate)
        && identityMatches(binding.pin.identity, candidate)
      ));
      if (session !== undefined) {
        binding.session = session;
        available.delete(session);
      }
    }
  }

  return bindings;
}

/**
 * Move the Pin bound to a live Agent Session by one position.
 * An unbound Pin or a move beyond either end leaves the order unchanged.
 *
 * @param {PinState} state
 * @param {LiveAgentSession} session
 * @param {"up" | "down"} direction
 * @returns {PinState}
 */
export function movePin(state, session, direction) {
  if (direction !== "up" && direction !== "down") {
    throw new TypeError(`Unsupported Pin move direction: ${direction}`);
  }

  const index = bindPins(state, [session])
    .findIndex((binding) => binding.session !== null);
  const targetIndex = index + (direction === "up" ? -1 : 1);
  if (index === -1 || targetIndex < 0 || targetIndex >= state.pins.length) {
    return createPinState(state.pins);
  }

  const pins = [...state.pins];
  [pins[index], pins[targetIndex]] = [pins[targetIndex], pins[index]];
  return createPinState(pins);
}

/**
 * Clear all durable Pins.
 *
 * @param {PinState} _state
 * @returns {PinState}
 */
export function clearPins(_state) {
  return createPinState();
}

/**
 * @param {PinIdentity} identity
 * @param {LiveAgentSession} session
 */
function identityMatches(identity, session) {
  if (identity.type === "weak") {
    return identity.terminalId === session.terminalId;
  }

  const candidate = strongIdentityFrom(session.agentSession);
  return candidate !== null
    && identity.source === candidate.source
    && identity.agent === candidate.agent
    && identity.kind === candidate.kind
    && identity.value === candidate.value;
}

/**
 * @param {string | undefined} terminalId
 * @returns {WeakPinIdentity | null}
 */
function weakIdentityFrom(terminalId) {
  return isNonEmptyString(terminalId)
    ? { type: "weak", terminalId }
    : null;
}

/**
 * @param {NativeAgentSessionIdentity | null | undefined} identity
 * @returns {StrongPinIdentity | null}
 */
function strongIdentityFrom(identity) {
  if (
    identity === null
    || identity === undefined
    || !isNonEmptyString(identity.source)
    || !isNonEmptyString(identity.agent)
    || !isNonEmptyString(identity.kind)
    || !isNonEmptyString(identity.value)
  ) {
    return null;
  }

  return {
    type: "strong",
    source: identity.source,
    agent: identity.agent,
    kind: identity.kind,
    value: identity.value,
  };
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}
