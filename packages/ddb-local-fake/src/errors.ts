/** Errors shaped like the AWS SDK v3 service exceptions (matched by `name`, as the data layer does). */
export class FakeDynamoError extends Error {
  readonly $fault = 'client';
  readonly $metadata = { httpStatusCode: 400 };

  constructor(
    name: string,
    message: string,
    readonly CancellationReasons?: readonly { Code: string; Message?: string }[],
  ) {
    super(message);
    this.name = name;
  }
}

export const validationError = (message: string): FakeDynamoError => new FakeDynamoError('ValidationException', message);
