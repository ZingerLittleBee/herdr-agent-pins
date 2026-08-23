export class HerdrInvalidJsonError extends Error {
  constructor(line, options) {
    super("Herdr returned an invalid JSON response", options);
    this.name = "HerdrInvalidJsonError";
    this.line = line;
  }
}

export class HerdrMismatchedIdError extends Error {
  constructor(requestId, responseId) {
    super(`Herdr response ID ${String(responseId)} did not match request ID ${requestId}`);
    this.name = "HerdrMismatchedIdError";
    this.requestId = requestId;
    this.responseId = responseId;
  }
}

export class HerdrApiError extends Error {
  constructor(code, message, responseId) {
    super(message);
    this.name = "HerdrApiError";
    this.code = code;
    this.responseId = responseId;
  }
}

export class HerdrEarlyCloseError extends Error {
  constructor(partialResponse) {
    super("Herdr closed the connection before sending a complete response");
    this.name = "HerdrEarlyCloseError";
    this.partialResponse = partialResponse;
  }
}

export class HerdrTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`Herdr request timed out after ${timeoutMs} ms`);
    this.name = "HerdrTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class HerdrRequestSerializationError extends Error {
  constructor(cause) {
    super(`Failed to serialize Herdr request: ${cause.message}`, { cause });
    this.name = "HerdrRequestSerializationError";
  }
}

export class HerdrTransportError extends Error {
  constructor(socketPath, cause) {
    super(`Failed to communicate with Herdr at ${socketPath}: ${cause.message}`, { cause });
    this.name = "HerdrTransportError";
    this.socketPath = socketPath;
  }
}
