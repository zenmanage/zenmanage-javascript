/**
 * Custom error classes for the SDK
 */

export class ZenmanageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZenmanageError';
    Object.setPrototypeOf(this, ZenmanageError.prototype);
  }
}

export class ConfigurationError extends ZenmanageError {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
    Object.setPrototypeOf(this, ConfigurationError.prototype);
  }
}

export class EvaluationError extends ZenmanageError {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationError';
    Object.setPrototypeOf(this, EvaluationError.prototype);
  }
}

/**
 * The rules couldn't be loaded. `refreshRules()` throws it and `getLoadError()` returns it.
 */
export class FetchRulesError extends ZenmanageError {
  /**
   * @param statusCode The HTTP status the last attempt failed with. Not set when it failed for
   *   another reason, such as a network error, a timeout or a response that can't be read.
   */
  constructor(
    message: string,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = 'FetchRulesError';
    Object.setPrototypeOf(this, FetchRulesError.prototype);
  }
}

export class InvalidRulesError extends ZenmanageError {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRulesError';
    Object.setPrototypeOf(this, InvalidRulesError.prototype);
  }
}
