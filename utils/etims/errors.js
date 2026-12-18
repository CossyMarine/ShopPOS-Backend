export class EtimsError extends Error {
  // retryable: false = the provider rejected the data. Retrying won't help until it is fixed.
  constructor(message, { retryable = true, code = null } = {}) {
    super(message);
    this.retryable = retryable;
    this.code = code;
  }
}
