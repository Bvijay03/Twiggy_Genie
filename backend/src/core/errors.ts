export interface StructuredErrorBody {
  error_code: string;
  message: string;
  hint: string;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: string;
  public readonly hint: string;

  constructor(statusCode: number, errorCode: string, message: string, hint: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.hint = hint;
  }

  toJSON(): StructuredErrorBody {
    return {
      error_code: this.errorCode,
      message: this.message,
      hint: this.hint,
    };
  }
}

export function toStructuredError(err: unknown): { statusCode: number; body: StructuredErrorBody } {
  if (err instanceof AppError) {
    return {
      statusCode: err.statusCode,
      body: err.toJSON(),
    };
  }

  return {
    statusCode: 500,
    body: {
      error_code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred while processing your request.',
      hint: 'Check request inputs and retry; contact support if the problem persists.',
    },
  };
}
